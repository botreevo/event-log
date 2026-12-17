// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Permissionless, timestamped, append-only Merkle logs.
/// @dev No owner, upgrade mechanism, or application-level authorization.
contract EventLog {
    uint256 private constant DAY = 86_400;
    /// @notice Appends that would push the price past initialWeiPerByte * 2^60 are rejected.
    uint256 public constant MAX_DOUBLINGS = 60;
    bytes32 public constant EMPTY_ROOT = keccak256("");
    address payable public constant FEE_SINK = payable(address(0));

    // One storage slot, so an append reads the whole config with one SLOAD.
    struct Config {
        uint64 targetBytesPerDay;
        uint64 freeBytes;
        uint48 doublingBytes;
        uint64 initialWeiPerByte;
        uint16 messageOverhead;
    }

    // One storage slot. Backlog is measured in byte-seconds per day:
    // one accounted byte adds DAY units; one elapsed second removes
    // targetBytesPerDay units. No fractional decay is lost on updates.
    // lastBlock is the block of the most recent append. Each Append event
    // carries the previous value, so the whole log can be read by walking
    // backwards from head(), one block per batch, with no wide log scans.
    struct Metadata {
        uint64 length;
        uint40 lastTimestamp;
        uint40 lastBlock;
        uint112 backlog;
    }

    struct Stream {
        Config config;
        Metadata meta;
        bytes32 root;
        bytes32[64] frontier;
    }

    mapping(bytes32 => Stream) private streams;
    bytes32 public immutable canonicalStream;

    event StreamCreated(bytes32 indexed stream, bytes32 indexed salt, Config config);
    /// @param prevBlock Block of the stream's previous append, or 0 for its first.
    /// Equal to this log's own block when the stream was already appended to in it.
    event Append(
        bytes32 indexed stream, uint64 indexed start, uint64 timestamp, uint64 prevBlock, bytes[] messages
    );

    error InvalidConfig();
    error UnknownStream();
    error EmptyBatch();
    error CapacityOverflow();
    error FeeOverflow();
    error InsufficientFee(uint256 required, uint256 supplied);
    error TransferFailed();

    constructor() {
        canonicalStream = _create(defaultConfig(), bytes32(0));
    }

    function defaultConfig() public pure returns (Config memory) {
        return Config(5_000_000, 256_000, 8_000, 10_000, 16);
    }

    function streamId(Config memory config, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(config, salt));
    }

    /// @notice Idempotent, permissionless creation. There is no stream owner.
    function create(Config calldata config, bytes32 salt) external returns (bytes32) {
        return _create(config, salt);
    }

    function _create(Config memory config, bytes32 salt) private returns (bytes32 id) {
        if (config.targetBytesPerDay == 0 || config.doublingBytes == 0 ||
            config.initialWeiPerByte == 0 || config.messageOverhead < 16) {
            revert InvalidConfig();
        }
        id = streamId(config, salt);
        Stream storage s = streams[id];
        if (s.config.targetBytesPerDay == 0) {
            s.config = config;
            emit StreamCreated(id, salt, config);
        }
    }

    function _stream(bytes32 id) private view returns (Stream storage s) {
        s = streams[id];
        if (s.config.targetBytesPerDay == 0) revert UnknownStream();
    }

    function getConfig(bytes32 id) external view returns (Config memory) {
        return _stream(id).config;
    }

    function checkpoint(bytes32 id) external view returns (uint64 length, bytes32 root) {
        Stream storage s = _stream(id);
        length = s.meta.length;
        root = length == 0 ? EMPTY_ROOT : s.root;
    }

    /// @notice Checkpoint plus where to find the most recent Append event.
    /// @dev lastBlock and lastTimestamp are those of the latest append, 0 if none.
    function head(bytes32 id)
        external view returns (uint64 length, bytes32 root, uint64 lastBlock, uint64 lastTimestamp)
    {
        Stream storage s = _stream(id);
        Metadata memory m = s.meta;
        length = m.length;
        root = length == 0 ? EMPTY_ROOT : s.root;
        lastBlock = m.lastBlock;
        lastTimestamp = m.lastTimestamp;
    }

    /// @notice Current decayed backlog in units of 1/86400 byte.
    function backlogUnits(bytes32 id) external view returns (uint256) {
        Stream storage s = _stream(id);
        return _decayed(s.meta, s.config.targetBytesPerDay);
    }

    function _decayed(Metadata memory meta, uint64 rate) private view returns (uint256) {
        uint256 elapsed = block.timestamp - uint256(meta.lastTimestamp);
        uint256 decay = elapsed * uint256(rate);
        return decay >= meta.backlog ? 0 : uint256(meta.backlog) - decay;
    }

    /// @dev Integral of a continuous piecewise-linear marginal price.
    /// At excess q*D, price is p0*2^q; interpolate linearly until (q+1)*D.
    /// The potential is rounded down in wei, so consecutive same-time
    /// appends telescope exactly.
    ///
    /// The price stops at MAX_DOUBLINGS: beyond it the stream rejects appends
    /// with FeeOverflow until the backlog decays, rather than quoting a fee.
    /// With d < 2^65 (uint48 bytes * DAY), u < d, pow <= 2^59 and p0 < 2^64,
    /// the numerator below is under 2^64 * 2 * 3 * 2^130 * 2^59 < 2^256, so
    /// the arithmetic cannot overflow for any config.
    function _potential(Config memory c, uint256 backlog) private pure returns (uint256) {
        uint256 free = uint256(c.freeBytes) * DAY;
        if (backlog <= free) return 0;
        uint256 x = backlog - free;
        uint256 d = uint256(c.doublingBytes) * DAY;
        uint256 q = x / d;
        uint256 u = x % d;
        if (q >= MAX_DOUBLINGS) revert FeeOverflow();
        uint256 pow = uint256(1) << q;
        // Exact rational integral in scaled units:
        // p0 * [3*d*d*(pow-1) + pow*(2*d*u + u*u)] / (2*d*DAY).
        // Split the full and partial intervals; round only the final sum.
        uint256 full = 3 * d * d * (pow - 1);
        uint256 partial_ = pow * (2 * d * u + u * u);
        return uint256(c.initialWeiPerByte) * (full + partial_) / (2 * d * DAY);
    }

    function _accountedSize(bytes[] calldata messages, uint32 overhead)
        private pure returns (uint256 size)
    {
        if (messages.length == 0) revert EmptyBatch();
        for (uint256 i; i < messages.length; ++i) {
            size += messages[i].length + uint256(overhead);
        }
    }

    function _price(Config memory c, Metadata memory m, uint256 size)
        private view returns (uint112 next, uint256 fee)
    {
        uint256 before_ = _decayed(m, c.targetBytesPerDay);
        if (size > (type(uint112).max - before_) / DAY) revert CapacityOverflow();
        next = uint112(before_ + size * DAY);
        fee = _potential(c, next) - _potential(c, before_);
    }

    /// @notice Quote the congestion fee at the current block timestamp.
    /// @dev Excludes transaction gas. A later transaction may pay a different fee.
    function quote(bytes32 id, bytes[] calldata messages) external view returns (uint256 fee) {
        Stream storage s = _stream(id);
        Config memory c = s.config;
        (, fee) = _price(c, s.meta, _accountedSize(messages, c.messageOverhead));
    }

    /// @notice Append a batch. msg.value is the maximum congestion fee;
    /// any excess is returned to the caller, which must accept ETH if overpaying.
    /// @return start Zero-based index of the first appended message.
    function append(bytes32 id, bytes[] calldata messages)
        external payable returns (uint64 start)
    {
        Stream storage s = _stream(id);
        Config memory c = s.config;
        Metadata memory m = s.meta;
        start = m.length;
        if (messages.length > uint256(type(uint64).max) - start ||
            block.timestamp > type(uint40).max || block.number > type(uint40).max) {
            revert CapacityOverflow();
        }
        (uint112 next, uint256 fee) = _price(c, m, _accountedSize(messages, c.messageOverhead));
        if (fee > msg.value) revert InsufficientFee(fee, msg.value);

        uint64 timestamp = uint64(block.timestamp);
        uint64 n = start;
        for (uint256 i; i < messages.length; ++i) {
            _push(s, n, leafHash(timestamp, messages[i]));
            ++n;
        }
        s.root = _root(s, n);
        s.meta = Metadata(n, uint40(timestamp), uint40(block.number), next);
        emit Append(id, start, timestamp, m.lastBlock, messages);

        // Effects precede interactions; no stream state changes after these calls.
        // Sending to the zero address is economic disposal, not a protocol burn.
        if (fee != 0) {
            (bool ok,) = FEE_SINK.call{value: fee}("");
            if (!ok) revert TransferFailed();
        }
        if (msg.value > fee) {
            (bool ok,) = payable(msg.sender).call{value: msg.value - fee}("");
            if (!ok) revert TransferFailed();
        }
    }

    function leafHash(uint64 timestamp, bytes calldata message) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(bytes1(0x00), timestamp, message));
    }

    function _node(bytes32 left, bytes32 right) private pure returns (bytes32) {
        return keccak256(abi.encodePacked(bytes1(0x01), left, right));
    }

    // Certificate Transparency-shaped tree, with Keccak instead of SHA-256.
    // Stale frontier entries are intentionally retained and ignored by count bits.
    function _push(Stream storage s, uint64 count, bytes32 h) private {
        uint256 level;
        uint256 n = count;
        while ((n & 1) != 0) {
            h = _node(s.frontier[level], h);
            n >>= 1;
            ++level;
        }
        s.frontier[level] = h;
    }

    function _root(Stream storage s, uint64 count) private view returns (bytes32 h) {
        if (count == 0) return EMPTY_ROOT;
        uint256 n = count;
        uint256 level;
        bool found;
        while (n != 0) {
            if ((n & 1) != 0) {
                bytes32 peak = s.frontier[level];
                h = found ? _node(peak, h) : peak;
                found = true;
            }
            n >>= 1;
            ++level;
        }
    }

    /// @notice Verify an ordered, unpadded inclusion proof (bottom-up siblings).
    /// @dev Caller must authenticate root and length separately. This proves
    /// inclusion, not application authorization, freshness, or completeness.
    function verifyInclusion(
        bytes32 root,
        uint64 length,
        uint64 index,
        uint64 timestamp,
        bytes calldata message,
        bytes32[] calldata proof
    ) external pure returns (bool) {
        if (index >= length) return false;
        uint256 fn = index;
        uint256 sn = uint256(length) - 1;
        bytes32 h = leafHash(timestamp, message);
        for (uint256 i; i < proof.length; ++i) {
            if (sn == 0) return false;
            if ((fn & 1) != 0 || fn == sn) {
                h = _node(proof[i], h);
                while (fn != 0 && (fn & 1) == 0) {
                    fn >>= 1;
                    sn >>= 1;
                }
            } else {
                h = _node(h, proof[i]);
            }
            fn >>= 1;
            sn >>= 1;
        }
        return sn == 0 && h == root;
    }
}
