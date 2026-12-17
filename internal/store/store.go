// Package store keeps followed streams' messages in SQLite.
package store

import (
	"database/sql"

	"github.com/ethereum/go-ethereum/common"
	_ "modernc.org/sqlite"
)

type Message struct {
	Index     uint64
	Timestamp uint64
	Block     uint64
	Tx        common.Hash
	Data      []byte
}

type Store struct{ db *sql.DB }

func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite", path+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)")
	if err != nil {
		return nil, err
	}
	// One connection: every write is a short transaction, and an in-memory
	// database (used in tests) exists per connection.
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`CREATE TABLE IF NOT EXISTS messages (
		stream BLOB NOT NULL,
		idx INTEGER NOT NULL,
		timestamp INTEGER NOT NULL,
		block INTEGER NOT NULL,
		tx BLOB NOT NULL,
		data BLOB NOT NULL,
		PRIMARY KEY (stream, idx)
	) WITHOUT ROWID`)
	if err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db}, nil
}

func (s *Store) Close() error { return s.db.Close() }

// Range returns up to limit messages starting at index start, in order.
func (s *Store) Range(stream common.Hash, start, limit uint64) ([]Message, error) {
	rows, err := s.db.Query(
		`SELECT idx, timestamp, block, tx, data FROM messages WHERE stream = ? AND idx >= ? ORDER BY idx LIMIT ?`,
		stream[:], int64(start), int64(limit))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Message
	for rows.Next() {
		var m Message
		var tx []byte
		if err := rows.Scan(&m.Index, &m.Timestamp, &m.Block, &tx, &m.Data); err != nil {
			return nil, err
		}
		m.Tx = common.BytesToHash(tx)
		if m.Data == nil {
			m.Data = []byte{}
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// Each calls fn for every stored message of the stream, in order.
func (s *Store) Each(stream common.Hash, fn func(Message)) error {
	const page = 2000
	for start := uint64(0); ; start += page {
		ms, err := s.Range(stream, start, page)
		if err != nil {
			return err
		}
		for _, m := range ms {
			fn(m)
		}
		if len(ms) < page {
			return nil
		}
	}
}

// Replace atomically drops the stream's messages at index cut and above and
// stores msgs in their place. msgs must start at cut and be contiguous.
func (s *Store) Replace(stream common.Hash, cut uint64, msgs []Message) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM messages WHERE stream = ? AND idx >= ?`, stream[:], int64(cut)); err != nil {
		return err
	}
	ins, err := tx.Prepare(`INSERT INTO messages (stream, idx, timestamp, block, tx, data) VALUES (?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer ins.Close()
	for _, m := range msgs {
		data := m.Data
		if data == nil {
			data = []byte{}
		}
		if _, err := ins.Exec(stream[:], int64(m.Index), int64(m.Timestamp), int64(m.Block), m.Tx[:], data); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// GetKV reads a small piece of service state; ok is false if it was never set.
func (s *Store) GetKV(key string) (value string, ok bool, err error) {
	if _, err = s.db.Exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`); err != nil {
		return
	}
	err = s.db.QueryRow(`SELECT v FROM kv WHERE k = ?`, key).Scan(&value)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	return value, err == nil, err
}

func (s *Store) SetKV(key, value string) error {
	if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`); err != nil {
		return err
	}
	_, err := s.db.Exec(`INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, key, value)
	return err
}
