package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/emersion/go-imap/v2"
)

// uidFile holds the permanent IMAP message numbers of one folder. A known key keeps its number, a new one
// gets the next, and a number is never given out twice: mail apps file their copy under it, so reuse would
// show them the wrong message.
type uidFile struct {
	Validity uint32              `json:"validity"`
	Next     imap.UID            `json:"next"`
	UIDs     map[string]imap.UID `json:"uids"`
}

// assignUIDs numbers every message now in a folder, given oldest first.
func assignUIDs(dir, folder string, keys []string) (*uidFile, error) {
	sum := sha256.Sum256([]byte(folder))
	path := filepath.Join(dir, hex.EncodeToString(sum[:])+".json")
	known := &uidFile{Validity: uint32(time.Now().Unix()), Next: 1}
	data, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(data, known)
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	now := &uidFile{Validity: known.Validity, Next: known.Next, UIDs: make(map[string]imap.UID, len(keys))}
	for _, key := range keys {
		uid := known.UIDs[key]
		if uid == 0 {
			uid = now.Next
			now.Next++
		}
		now.UIDs[key] = uid
	}
	if err == nil && now.Next == known.Next && len(now.UIDs) == len(known.UIDs) {
		return now, nil
	}
	if data, err = json.Marshal(now); err != nil {
		return nil, err
	}
	return now, writeFile(path, data)
}
