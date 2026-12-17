// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {EventLog} from "../src/EventLog.sol";

/// Naive RFC 6962 tree, straight from the spec's recursive definitions.
/// The contract's incremental frontier has to agree with it.
library Ref {
    function node(bytes32 l, bytes32 r) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(bytes1(0x01), l, r));
    }

    function split(uint256 n) internal pure returns (uint256 k) {
        k = 1;
        while (k * 2 < n) k *= 2;
    }

    function root(bytes32[] memory leaves, uint256 lo, uint256 n) internal pure returns (bytes32) {
        if (n == 0) return keccak256("");
        if (n == 1) return leaves[lo];
        uint256 k = split(n);
        return node(root(leaves, lo, k), root(leaves, lo + k, n - k));
    }

    function pathLen(uint256 m, uint256 n) internal pure returns (uint256) {
        if (n <= 1) return 0;
        uint256 k = split(n);
        return 1 + (m < k ? pathLen(m, k) : pathLen(m - k, n - k));
    }

    /// PATH(m, D[lo:lo+n]), bottom-up.
    function path(bytes32[] memory leaves, uint256 lo, uint256 m, uint256 n)
        internal pure returns (bytes32[] memory out)
    {
        out = new bytes32[](pathLen(m, n));
        uint256 i = out.length;
        while (n > 1) {
            uint256 k = split(n);
            if (m < k) {
                out[--i] = root(leaves, lo + k, n - k);
                n = k;
            } else {
                out[--i] = root(leaves, lo, k);
                lo += k;
                m -= k;
                n -= k;
            }
        }
    }
}

contract Rejector {
    function go(EventLog el, bytes32 id, bytes[] calldata msgs) external payable {
        el.append{value: msg.value}(id, msgs);
    }
}

contract EventLogTest is Test {
    EventLog el;
    bytes32 canon;
    uint256 constant DAY = 86_400;

    event StreamCreated(bytes32 indexed stream, bytes32 indexed salt, EventLog.Config config);
    event Append(
        bytes32 indexed stream, uint64 indexed start, uint64 timestamp, uint64 prevBlock, bytes[] messages
    );

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.roll(1000);
        el = new EventLog();
        canon = el.canonicalStream();
    }

    receive() external payable {}

    function one(bytes memory m) internal pure returns (bytes[] memory a) {
        a = new bytes[](1);
        a[0] = m;
    }

    function blob(uint256 n) internal pure returns (bytes[] memory) {
        return one(new bytes(n));
    }

    // Small numbers make the fee arithmetic checkable by hand:
    // 1000 bytes/day drain, 100 free, price doubles every 100 bytes from 1000 wei/byte.
    function small() internal returns (bytes32) {
        return el.create(EventLog.Config(1000, 100, 100, 1000, 16), bytes32(uint256(1)));
    }

    // ---- streams ----

    function test_canonicalStream() public view {
        EventLog.Config memory c = el.getConfig(canon);
        assertEq(c.targetBytesPerDay, 5_000_000);
        assertEq(c.messageOverhead, 16);
        assertEq(canon, el.streamId(el.defaultConfig(), bytes32(0)));
        (uint64 length, bytes32 root) = el.checkpoint(canon);
        assertEq(length, 0);
        assertEq(root, keccak256(""));
    }

    function test_createIsIdempotent() public {
        EventLog.Config memory c = EventLog.Config(1, 100, 1, 1, 16);
        bytes32 id = el.streamId(c, bytes32("s"));
        vm.expectEmit();
        emit StreamCreated(id, bytes32("s"), c);
        assertEq(el.create(c, bytes32("s")), id);

        el.append(id, one("x"));
        vm.recordLogs();
        assertEq(el.create(c, bytes32("s")), id);
        assertEq(vm.getRecordedLogs().length, 0);
        (uint64 length,) = el.checkpoint(id);
        assertEq(length, 1);
    }

    function test_invalidConfigs() public {
        EventLog.Config memory ok = EventLog.Config(1, 0, 1, 1, 16);
        EventLog.Config memory c;
        c = ok; c.targetBytesPerDay = 0;
        vm.expectRevert(EventLog.InvalidConfig.selector); el.create(c, 0);
        c = ok; c.doublingBytes = 0;
        vm.expectRevert(EventLog.InvalidConfig.selector); el.create(c, 0);
        c = ok; c.initialWeiPerByte = 0;
        vm.expectRevert(EventLog.InvalidConfig.selector); el.create(c, 0);
        c = ok; c.messageOverhead = 15;
        vm.expectRevert(EventLog.InvalidConfig.selector); el.create(c, 0);
    }

    function test_unknownStream() public {
        vm.expectRevert(EventLog.UnknownStream.selector);
        el.append(bytes32("nope"), one("x"));
        vm.expectRevert(EventLog.UnknownStream.selector);
        el.checkpoint(bytes32("nope"));
    }

    function test_emptyBatch() public {
        vm.expectRevert(EventLog.EmptyBatch.selector);
        el.append(canon, new bytes[](0));
    }

    // ---- the tree ----

    function test_rootMatchesReference(uint8 batches, uint256 seed) public {
        uint256 total;
        bytes32[] memory leaves = new bytes32[](300);
        batches = uint8(bound(batches, 1, 12));
        for (uint256 b; b < batches; ++b) {
            uint256 n = 1 + uint256(keccak256(abi.encode(seed, b))) % 9;
            bytes[] memory msgs = new bytes[](n);
            vm.warp(block.timestamp + b);
            for (uint256 i; i < n; ++i) {
                msgs[i] = abi.encodePacked(seed, b, i);
                leaves[total + i] = keccak256(abi.encodePacked(bytes1(0x00), uint64(block.timestamp), msgs[i]));
            }
            assertEq(el.append(canon, msgs), total);
            total += n;
            (uint64 length, bytes32 root) = el.checkpoint(canon);
            assertEq(length, total);
            assertEq(root, Ref.root(leaves, 0, total));
        }
    }

    function test_inclusionEveryIndexEverySize() public {
        uint256 max = 40;
        bytes32[] memory leaves = new bytes32[](max);
        uint64 ts = uint64(block.timestamp);
        for (uint256 n = 1; n <= max; ++n) {
            bytes memory m = abi.encodePacked("m", n);
            el.append(canon, one(m));
            leaves[n - 1] = el.leafHash(ts, m);
            (, bytes32 root) = el.checkpoint(canon);
            for (uint256 i; i < n; ++i) {
                bytes memory mi = abi.encodePacked("m", i + 1);
                bytes32[] memory p = Ref.path(leaves, 0, i, n);
                assertTrue(el.verifyInclusion(root, uint64(n), uint64(i), ts, mi, p));
                // Wrong index, wrong size, wrong content, wrong timestamp, short and long proofs.
                assertFalse(el.verifyInclusion(root, uint64(n), uint64(i), ts + 1, mi, p));
                assertFalse(el.verifyInclusion(root, uint64(n), uint64(i), ts, "other", p));
                if (n > 1) {
                    assertFalse(el.verifyInclusion(root, uint64(n), uint64((i + 1) % n), ts, mi, p));
                    bytes32[] memory short_ = new bytes32[](p.length - 1);
                    for (uint256 j; j < short_.length; ++j) short_[j] = p[j];
                    assertFalse(el.verifyInclusion(root, uint64(n), uint64(i), ts, mi, short_));
                }
                bytes32[] memory long_ = new bytes32[](p.length + 1);
                for (uint256 j; j < p.length; ++j) long_[j] = p[j];
                assertFalse(el.verifyInclusion(root, uint64(n), uint64(i), ts, mi, long_));
                assertFalse(el.verifyInclusion(root, uint64(n), uint64(n), ts, mi, p));
            }
        }
    }

    // ---- reading backwards ----

    function test_prevBlockChain() public {
        (,, uint64 lastBlock, uint64 lastTs) = el.head(canon);
        assertEq(lastBlock, 0);
        assertEq(lastTs, 0);

        vm.expectEmit();
        emit Append(canon, 0, uint64(block.timestamp), 0, one("a"));
        el.append(canon, one("a"));

        // Second append in the same block points at its own block.
        vm.expectEmit();
        emit Append(canon, 1, uint64(block.timestamp), 1000, one("b"));
        el.append(canon, one("b"));

        vm.roll(1234);
        vm.warp(block.timestamp + 468);
        vm.expectEmit();
        emit Append(canon, 2, uint64(block.timestamp), 1000, one("c"));
        el.append(canon, one("c"));

        uint64 length;
        (length,, lastBlock, lastTs) = el.head(canon);
        assertEq(length, 3);
        assertEq(lastBlock, 1234);
        assertEq(lastTs, block.timestamp);
    }

    // ---- fees ----

    function test_freeWithinAllowance() public {
        // 256,000 free bytes: a 255,984-byte message plus 16 overhead lands exactly on it.
        assertEq(el.quote(canon, blob(255_984)), 0);
        assertEq(el.quote(canon, blob(255_985)), 10_000); // one byte over, at p0 (rounded down from p0 * (1 + 1/16000))
        el.append(canon, blob(255_984));
        assertEq(el.backlogUnits(canon), 256_000 * DAY);
    }

    function test_feeByHand() public {
        bytes32 id = small();
        // 84 + 16 = 100 bytes: exactly the free allowance.
        assertEq(el.quote(id, blob(84)), 0);
        // 200 bytes: 100 excess = one full doubling interval. Price goes 1000 -> 2000 linearly: 150,000.
        assertEq(el.quote(id, blob(184)), 150_000);
        // 250 bytes: plus half the next interval, 2000 -> 3000 over 50 bytes: 125,000.
        assertEq(el.quote(id, blob(234)), 275_000);
        // 300 bytes: two full intervals: 150,000 + 300,000.
        assertEq(el.quote(id, blob(284)), 450_000);
    }

    function test_appendsTelescope(uint16 a, uint16 b) public {
        bytes32 id = small();
        uint256 sa = bound(a, 0, 1500);
        uint256 sb = bound(b, 0, 1500);
        bytes[] memory both = new bytes[](2);
        both[0] = new bytes(sa);
        both[1] = new bytes(sb);
        uint256 whole = el.quote(id, both);

        uint256 f1 = el.quote(id, blob(sa));
        el.append{value: f1}(id, blob(sa));
        uint256 f2 = el.quote(id, blob(sb));
        assertEq(f1 + f2, whole);
    }

    function test_decay() public {
        bytes32 id = small();
        el.append{value: 1 ether}(id, blob(284)); // backlog 300 bytes
        assertEq(el.backlogUnits(id), 300 * DAY);
        // 1000 bytes/day: 86.4 seconds per byte.
        vm.warp(block.timestamp + 8640);
        assertEq(el.backlogUnits(id), 200 * DAY);
        // Fractions of a byte are kept: after one second, 1000 units are gone, not zero.
        vm.warp(block.timestamp + 1);
        assertEq(el.backlogUnits(id), 200 * DAY - 1000);
        vm.warp(block.timestamp + 365 days);
        assertEq(el.backlogUnits(id), 0);
        assertEq(el.quote(id, blob(84)), 0);
    }

    function test_feePaidAndExcessRefunded() public {
        bytes32 id = small();
        uint256 sinkBefore = address(0).balance;
        uint256 meBefore = address(this).balance;
        el.append{value: 1 ether}(id, blob(184));
        assertEq(address(0).balance - sinkBefore, 150_000);
        assertEq(meBefore - address(this).balance, 150_000);
        assertEq(address(el).balance, 0);
    }

    function test_insufficientFee() public {
        bytes32 id = small();
        vm.expectRevert(abi.encodeWithSelector(EventLog.InsufficientFee.selector, 150_000, 149_999));
        el.append{value: 149_999}(id, blob(184));
        el.append{value: 150_000}(id, blob(184));
    }

    function test_refundToRejectingCallerReverts() public {
        bytes32 id = small();
        Rejector r = new Rejector();
        vm.expectRevert(EventLog.TransferFailed.selector);
        r.go{value: 150_001}(el, id, blob(184));
        r.go{value: 150_000}(el, id, blob(184)); // exact payment needs no refund
    }

    function test_feeOverflowIsNamed() public {
        bytes32 id = small();
        // 100 free + 60 * 100 bytes reaches the cap; one byte less is still priced.
        uint256 atCap = 100 + 60 * 100 - 16;
        vm.expectRevert(EventLog.FeeOverflow.selector);
        el.quote(id, blob(atCap));
        uint256 fee = el.quote(id, blob(atCap - 1));
        // Just under the cap the marginal price is about 1000 * 2^60 wei per byte.
        assertGt(fee, 1000 * 100 * (uint256(1) << 59));

        vm.expectRevert(EventLog.FeeOverflow.selector);
        el.quote(canon, blob(256_000 + 60 * 8_000));
    }

    function test_noArithmeticPanicForAnyConfig(
        uint64 target, uint64 free, uint48 doubling, uint64 p0, uint16 overhead, uint256 size, uint32 wait
    ) public {
        EventLog.Config memory c = EventLog.Config(
            uint64(bound(target, 1, type(uint64).max)),
            free,
            uint48(bound(doubling, 1, type(uint48).max)),
            uint64(bound(p0, 1, type(uint64).max)),
            uint16(bound(overhead, 16, type(uint16).max))
        );
        bytes32 id = el.create(c, 0);
        size = bound(size, 0, 60_000);
        vm.deal(address(this), type(uint256).max);
        for (uint256 i; i < 4; ++i) {
            try el.quote(id, blob(size)) returns (uint256 fee) {
                el.append{value: fee}(id, blob(size));
            } catch (bytes memory err) {
                assertEq(bytes4(err), EventLog.FeeOverflow.selector);
            }
            vm.warp(block.timestamp + wait);
        }
    }

    function test_gas() public {
        el.append(canon, one("warm up the slots"));
        vm.roll(block.number + 1);
        uint256 g = gasleft();
        el.append(canon, one("hello"));
        emit log_named_uint("append one short message (warm call, excludes 21000)", g - gasleft());
    }
}
