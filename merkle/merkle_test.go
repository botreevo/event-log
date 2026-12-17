package merkle

import (
	"fmt"
	"testing"
)

// naive is MTH from RFC 6962, by the book.
func naive(leaves []Hash) Hash {
	switch len(leaves) {
	case 0:
		return EmptyRoot
	case 1:
		return leaves[0]
	}
	k := 1
	for k*2 < len(leaves) {
		k *= 2
	}
	return Node(naive(leaves[:k]), naive(leaves[k:]))
}

func TestRootsAndProofs(t *testing.T) {
	var tree Tree
	var leaves []Hash
	if tree.Root(0) != EmptyRoot {
		t.Fatal("empty root")
	}
	for n := uint64(1); n <= 130; n++ {
		leaf := Leaf(1_800_000_000+n, []byte(fmt.Sprint("m", n)))
		tree.Append(leaf)
		leaves = append(leaves, leaf)
		// Every earlier size stays answerable after later appends.
		for size := uint64(1); size <= n; size++ {
			if n != 130 && size != n {
				continue
			}
			root := tree.Root(size)
			if root != naive(leaves[:size]) {
				t.Fatalf("root of %d (tree at %d)", size, n)
			}
			for i := uint64(0); i < size; i++ {
				p := tree.Proof(i, size)
				if !Verify(root, size, i, leaves[i], p) {
					t.Fatalf("proof %d/%d rejected", i, size)
				}
				if Verify(root, size, i, leaves[(i+1)%size], p) && size > 1 {
					t.Fatalf("proof %d/%d accepted the wrong leaf", i, size)
				}
				if size > 1 && Verify(root, size, i, leaves[i], p[:len(p)-1]) {
					t.Fatalf("short proof %d/%d accepted", i, size)
				}
			}
		}
	}
}

func TestTruncate(t *testing.T) {
	var a, b Tree
	for i := 0; i < 100; i++ {
		a.Append(Leaf(uint64(i), nil))
	}
	for _, cut := range []uint64{100, 77, 64, 63, 1, 0} {
		a.Truncate(cut)
		if a.Len() != cut {
			t.Fatalf("len after truncate to %d: %d", cut, a.Len())
		}
		// Regrow differently and compare with a tree built fresh.
		b = Tree{}
		for i := uint64(0); i < cut; i++ {
			b.Append(Leaf(i, nil))
		}
		for i := 0; i < 9; i++ {
			a.Append(Leaf(9, []byte{byte(i)}))
			b.Append(Leaf(9, []byte{byte(i)}))
		}
		if a.Root(a.Len()) != b.Root(b.Len()) {
			t.Fatalf("root after truncating to %d and regrowing", cut)
		}
		a.Truncate(cut)
	}
}
