// Package merkle implements the EventLog contract's tree off-chain: the
// Certificate Transparency (RFC 6962) shape with Keccak-256, and leaves that
// commit to a timestamp as well as the message.
package merkle

import (
	"encoding/binary"
	"math/bits"

	"golang.org/x/crypto/sha3"
)

type Hash = [32]byte

// EmptyRoot is the root of a log with no messages: keccak256("").
var EmptyRoot = keccak()

func keccak(parts ...[]byte) (h Hash) {
	d := sha3.NewLegacyKeccak256()
	for _, p := range parts {
		d.Write(p)
	}
	d.Sum(h[:0])
	return
}

// Leaf is keccak256(0x00 ++ uint64 big-endian timestamp ++ message).
func Leaf(timestamp uint64, message []byte) Hash {
	var ts [8]byte
	binary.BigEndian.PutUint64(ts[:], timestamp)
	return keccak([]byte{0}, ts[:], message)
}

// Node is keccak256(0x01 ++ left ++ right).
func Node(left, right Hash) Hash {
	return keccak([]byte{1}, left[:], right[:])
}

// Tree keeps the hash of every complete subtree, so roots and inclusion
// proofs for any earlier size cost O(log n) hashes. It is not safe for
// concurrent use.
type Tree struct {
	// levels[k][i] covers leaves [i<<k, (i+1)<<k).
	levels [][]Hash
}

func (t *Tree) Len() uint64 {
	if len(t.levels) == 0 {
		return 0
	}
	return uint64(len(t.levels[0]))
}

func (t *Tree) Append(leaf Hash) {
	if len(t.levels) == 0 {
		t.levels = append(t.levels, nil)
	}
	t.levels[0] = append(t.levels[0], leaf)
	for k := 0; len(t.levels[k])%2 == 0; k++ {
		if k+1 == len(t.levels) {
			t.levels = append(t.levels, nil)
		}
		l := t.levels[k]
		t.levels[k+1] = append(t.levels[k+1], Node(l[len(l)-2], l[len(l)-1]))
	}
}

// Truncate drops every leaf at index n and above.
func (t *Tree) Truncate(n uint64) {
	for k := range t.levels {
		if keep := n >> uint(k); uint64(len(t.levels[k])) > keep {
			t.levels[k] = t.levels[k][:keep]
		}
	}
}

// LeafAt returns the leaf hash at index i, which must be below Len.
func (t *Tree) LeafAt(i uint64) Hash { return t.levels[0][i] }

// split is the largest power of two strictly less than n (n >= 2).
func split(n uint64) uint64 {
	return 1 << (bits.Len64(n-1) - 1)
}

// subtree is the RFC 6962 hash of leaves [lo, lo+n). lo is always a multiple
// of the largest power of two not exceeding n, as it is throughout the
// recursion from lo = 0.
func (t *Tree) subtree(lo, n uint64) Hash {
	if n&(n-1) == 0 {
		k := uint(bits.TrailingZeros64(n))
		return t.levels[k][lo>>k]
	}
	k := split(n)
	return Node(t.subtree(lo, k), t.subtree(lo+k, n-k))
}

// Root is the root of the first n leaves. It panics if n exceeds Len.
func (t *Tree) Root(n uint64) Hash {
	if n > t.Len() {
		panic("merkle: root beyond tree")
	}
	if n == 0 {
		return EmptyRoot
	}
	return t.subtree(0, n)
}

// Proof is the inclusion proof for leaf index in the tree of the first n
// leaves, as bottom-up siblings: the form the contract's verifyInclusion takes.
// It panics unless index < n <= Len.
func (t *Tree) Proof(index, n uint64) []Hash {
	if index >= n || n > t.Len() {
		panic("merkle: proof out of range")
	}
	var topDown []Hash
	lo := uint64(0)
	for n > 1 {
		k := split(n)
		if index < k {
			topDown = append(topDown, t.subtree(lo+k, n-k))
			n = k
		} else {
			topDown = append(topDown, t.subtree(lo, k))
			lo, index, n = lo+k, index-k, n-k
		}
	}
	for i, j := 0, len(topDown)-1; i < j; i, j = i+1, j-1 {
		topDown[i], topDown[j] = topDown[j], topDown[i]
	}
	return topDown
}

// Verify checks an inclusion proof the same way the contract does (RFC 9162, 2.1.3.2).
func Verify(root Hash, length, index uint64, leaf Hash, proof []Hash) bool {
	if index >= length {
		return false
	}
	fn, sn, h := index, length-1, leaf
	for _, p := range proof {
		if sn == 0 {
			return false
		}
		if fn&1 != 0 || fn == sn {
			h = Node(p, h)
			for fn != 0 && fn&1 == 0 {
				fn >>= 1
				sn >>= 1
			}
		} else {
			h = Node(h, p)
		}
		fn >>= 1
		sn >>= 1
	}
	return sn == 0 && h == root
}
