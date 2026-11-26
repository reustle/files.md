package fs

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/spf13/afero"
	"github.com/stretchr/testify/require"
)

func TestDurableNotesNeedNoBackupArchive(t *testing.T) {
	root := t.TempDir()
	backend := &DurableOSFS{Fs: afero.NewOsFs(), Root: root}
	store, err := NewFS(root, backend)
	require.NoError(t, err)
	require.NoError(t, store.WriteNote("Note.md", "original", ""))
	require.NoError(t, store.WriteNote("Note.md", "edited", ContentVersion("original")))
	require.ErrorIs(t, store.WriteNote("Note.md", "stale edit", ContentVersion("original")), ErrNoteConflict)
	require.ErrorIs(t, store.DeleteNote("Note.md", ContentVersion("original")), ErrNoteConflict)
	note, err := store.ReadNote("Note.md")
	require.NoError(t, err)
	require.Equal(t, "edited", note.Content)
	require.NoError(t, backend.Rename(filepath.Join(root, "Note.md"), filepath.Join(root, "Renamed.md")))
	require.NoError(t, store.DeleteNote("Renamed.md", ContentVersion("edited")))
	entries, err := os.ReadDir(root)
	require.NoError(t, err)
	require.Empty(t, entries, "no history or staging files should remain")
}

func TestDurableOSFSRejectsUnsafeFileMutations(t *testing.T) {
	for _, kind := range []string{"outside root", "linked file", "linked ancestor", "directory"} {
		t.Run(kind, func(t *testing.T) {
			root, other := t.TempDir(), t.TempDir()
			target := filepath.Join(other, "Note.md")
			require.NoError(t, os.WriteFile(target, []byte("keep external content"), 0600))
			var unsafe string
			switch kind {
			case "outside root":
				unsafe = target
			case "linked file":
				unsafe = filepath.Join(root, "Link.md")
				require.NoError(t, os.Symlink(target, unsafe))
			case "linked ancestor":
				require.NoError(t, os.Symlink(other, filepath.Join(root, "link")))
				unsafe = filepath.Join(root, "link", "Note.md")
			case "directory":
				unsafe = filepath.Join(root, "Directory.md")
				require.NoError(t, os.Mkdir(unsafe, 0700))
			}
			backend := &DurableOSFS{Fs: afero.NewOsFs(), Root: root}
			safe := filepath.Join(root, "Safe.md")
			require.NoError(t, os.WriteFile(safe, []byte("keep source"), 0600))
			require.Error(t, afero.WriteFile(backend, unsafe, []byte("replacement"), 0600))
			_, err := backend.Create(unsafe)
			require.Error(t, err)
			require.Error(t, backend.Remove(unsafe))
			require.Error(t, backend.RemoveAll(unsafe))
			require.Error(t, backend.Rename(safe, unsafe))
			require.Error(t, backend.Rename(unsafe, safe))
			data, err := os.ReadFile(target)
			require.NoError(t, err)
			require.Equal(t, "keep external content", string(data))
			data, err = os.ReadFile(safe)
			require.NoError(t, err)
			require.Equal(t, "keep source", string(data))
		})
	}
}

type directorySyncFailureFS struct{ afero.Fs }

func (f directorySyncFailureFS) Open(name string) (afero.File, error) {
	file, err := f.Fs.Open(name)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, err
	}
	if info.IsDir() {
		return failingNoteFile{File: file, stage: "sync"}, nil
	}
	return file, err
}

func TestDurableOSFSDoesNotAcknowledgeFailedDirectorySync(t *testing.T) {
	for _, operation := range []string{"rename", "remove", "remove empty directory"} {
		t.Run(operation, func(t *testing.T) {
			root := t.TempDir()
			backend := &DurableOSFS{Fs: directorySyncFailureFS{afero.NewOsFs()}, Root: root}
			source := filepath.Join(root, "Source.md")
			require.NoError(t, os.WriteFile(source, []byte("content"), 0600))
			switch operation {
			case "rename":
				destination := filepath.Join(root, "Destination.md")
				require.ErrorIs(t, backend.Rename(source, destination), os.ErrPermission)
				data, err := os.ReadFile(destination)
				require.NoError(t, err)
				require.Equal(t, "content", string(data))
			case "remove":
				require.ErrorIs(t, backend.Remove(source), os.ErrPermission)
				require.NoFileExists(t, source)
			case "remove empty directory":
				dir := filepath.Join(root, "Empty")
				require.NoError(t, os.Mkdir(dir, 0700))
				require.ErrorIs(t, backend.RemoveEmptyDirectory(dir), os.ErrPermission)
				require.NoDirExists(t, dir)
			}
		})
	}
}
