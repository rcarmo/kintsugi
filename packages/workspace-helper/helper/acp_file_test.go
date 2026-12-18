package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestACPFileUsesRootAndDoesNotReplaceSymlinks(t *testing.T) {
	work := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("untouched"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(work, "escape")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Dir(outside), filepath.Join(work, "alias")); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(work)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	for _, path := range []string{"../outside.txt", outside, "escape", "alias/outside.txt"} {
		var output bytes.Buffer
		if acpFile(root, path, false, nil, &output) == nil {
			t.Fatalf("read escaped through %s", path)
		}
		if acpFile(root, path, true, strings.NewReader("overwrite"), nil) == nil {
			t.Fatalf("write escaped through %s", path)
		}
	}
	if err := acpFile(root, "notes.txt", true, strings.NewReader("hello ✓"), nil); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	if err := acpFile(root, "notes.txt", false, nil, &output); err != nil || output.String() != "hello ✓" {
		t.Fatalf("read=%q err=%v", output.String(), err)
	}
	if err := acpFile(root, "notes.txt", true, strings.NewReader(strings.Repeat("q", acpFileLimit+1)), nil); err == nil {
		t.Fatal("oversized write accepted")
	}
	if data, err := os.ReadFile(outside); err != nil || string(data) != "untouched" {
		t.Fatalf("outside=%q err=%v", data, err)
	}
}
