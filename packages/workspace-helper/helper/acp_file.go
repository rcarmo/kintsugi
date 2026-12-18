package main

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"unicode/utf8"
)

const acpFileLimit = 256 * 1024

func acpFile(root *os.Root, path string, write bool, input io.Reader, output io.Writer) error {
	if !filepath.IsLocal(path) || path == "." || filepath.Clean(path) != path {
		return fmt.Errorf("invalid Workspace path")
	}
	if !write {
		file, err := root.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("ACP requires a regular text file")
		}
		data, err := io.ReadAll(io.LimitReader(file, acpFileLimit+1))
		if err != nil {
			return err
		}
		if len(data) > acpFileLimit || !utf8.Valid(data) {
			return fmt.Errorf("ACP file is too large or not UTF-8")
		}
		_, err = output.Write(data)
		return err
	}
	data, err := io.ReadAll(io.LimitReader(input, acpFileLimit+1))
	if err != nil {
		return err
	}
	if len(data) > acpFileLimit || !utf8.Valid(data) {
		return fmt.Errorf("ACP file is too large or not UTF-8")
	}
	mode := os.FileMode(0600)
	if info, statErr := root.Lstat(path); statErr == nil {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("ACP writes require a regular file, not a symlink")
		}
		mode = info.Mode().Perm()
	} else if !os.IsNotExist(statErr) {
		return statErr
	}
	var random [12]byte
	if _, err := rand.Read(random[:]); err != nil {
		return err
	}
	tmp := filepath.Join(filepath.Dir(path), ".kintsugi-acp-"+hex.EncodeToString(random[:]))
	defer root.Remove(tmp)
	file, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	_, writeErr := file.Write(data)
	closeErr := file.Close()
	if writeErr != nil {
		return writeErr
	}
	if closeErr != nil {
		return closeErr
	}
	return root.Rename(tmp, path)
}

func runACPFile(args []string) error {
	if os.Geteuid() == 0 {
		return fmt.Errorf("ACP file operations require the unprivileged Workspace user")
	}
	root, err := os.OpenRoot("/work")
	if err != nil {
		return err
	}
	defer root.Close()
	if len(args) == 1 && args[0] == "acp-file-probe" {
		return nil
	}
	if len(args) != 2 || (args[0] != "acp-file-read" && args[0] != "acp-file-write") {
		return fmt.Errorf("invalid ACP file action")
	}
	return acpFile(root, args[1], args[0] == "acp-file-write", os.Stdin, os.Stdout)
}
