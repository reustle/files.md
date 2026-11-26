package fs

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/spf13/afero"
)

// Syncing the file is not enough: the directory entry created by rename/remove
// must reach disk before a save can be acknowledged.
func syncDirectory(backend afero.Fs, name string) error {
	dir, err := backend.Open(name)
	if err != nil {
		return err
	}
	err = dir.Sync()
	closeErr := dir.Close()
	if err != nil {
		return err
	}
	return closeErr
}

func durableMkdirAll(name string, perm os.FileMode) error {
	info, err := os.Lstat(name)
	if err == nil {
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("not a real directory: %s", name)
		}
		if parent := filepath.Dir(name); parent != name {
			if err := durableMkdirAll(parent, perm); err != nil {
				return err
			}
			// This can be a retry after mkdir succeeded but syncing its parent
			// failed, so an existing entry still needs a durability barrier.
			return syncDirectory(afero.NewOsFs(), parent)
		}
		return nil
	}
	if !os.IsNotExist(err) {
		return err
	}
	parent := filepath.Dir(name)
	if err := durableMkdirAll(parent, perm); err != nil {
		return err
	}
	if err := os.Mkdir(name, perm); err != nil && !os.IsExist(err) {
		return err
	}
	info, err = os.Lstat(name)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("not a real directory: %s", name)
	}
	return syncDirectory(afero.NewOsFs(), parent)
}

// DurableOSFS guards local note mutations and syncs directory entries before
// acknowledging changes. Historical backups belong to the storage setup.
type DurableOSFS struct {
	afero.Fs
	Root string
}

func (d *DurableOSFS) LstatIfPossible(name string) (os.FileInfo, bool, error) {
	info, err := os.Lstat(name)
	return info, true, err
}

func (d *DurableOSFS) checkFileMutation(name string) error {
	rel, err := filepath.Rel(d.Root, name)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return fmt.Errorf("path outside notes folder")
	}
	// Do not follow links out of the notes folder during a mutation.
	current := d.Root
	for _, part := range strings.Split(rel, string(os.PathSeparator)) {
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing to change symlink %s", current)
		}
	}
	info, err := os.Stat(name)
	if err != nil {
		return err
	}
	if info.IsDir() {
		return fmt.Errorf("refusing directory mutation")
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("unsupported file type: %s", name)
	}
	return nil
}

func (d *DurableOSFS) MkdirAll(name string, perm os.FileMode) error {
	return durableMkdirAll(name, perm)
}

func (d *DurableOSFS) OpenFile(name string, flag int, perm os.FileMode) (afero.File, error) {
	if flag&(os.O_WRONLY|os.O_RDWR|os.O_APPEND|os.O_TRUNC|os.O_CREATE) != 0 {
		if err := d.checkFileMutation(name); err != nil {
			return nil, err
		}
	}
	return d.Fs.OpenFile(name, flag, perm)
}

func (d *DurableOSFS) Create(name string) (afero.File, error) {
	return d.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0666)
}

func (d *DurableOSFS) Remove(name string) error {
	if err := d.checkFileMutation(name); err != nil {
		return err
	}
	if err := d.Fs.Remove(name); err != nil {
		return err
	}
	return syncDirectory(d.Fs, filepath.Dir(name))
}

func (d *DurableOSFS) RemoveAll(name string) error {
	return fmt.Errorf("recursive deletion disabled for notes")
}

func (d *DurableOSFS) Rename(oldname, newname string) error {
	if err := d.checkFileMutation(oldname); err != nil {
		return err
	}
	if err := d.checkFileMutation(newname); err != nil {
		return err
	}
	if err := d.Fs.Rename(oldname, newname); err != nil {
		return err
	}
	if err := syncDirectory(d.Fs, filepath.Dir(newname)); err != nil {
		return err
	}
	if filepath.Dir(oldname) != filepath.Dir(newname) {
		return syncDirectory(d.Fs, filepath.Dir(oldname))
	}
	return nil
}

// Rmdir cannot remove a file or a nonempty directory, even if an external
// process changed the entry after the caller validated its path.
func (d *DurableOSFS) RemoveEmptyDirectory(name string) error {
	if err := syscall.Rmdir(name); err != nil {
		return err
	}
	return syncDirectory(d.Fs, filepath.Dir(name))
}
