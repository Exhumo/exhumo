package pkg

import (
	"os"
	"testing"
)

func TestFixtures(t *testing.T) {
	wd, _ := os.Getwd()
	a, err := Load("testdata/sub/hello.txt")
	if err != nil {
		t.Fatalf("cwd %s: %v", wd, err)
	}
	b, err := Load("rules.yaml")
	if err != nil {
		t.Fatalf("cwd %s: %v", wd, err)
	}
	if _, err := os.Stat("other/data.txt"); err == nil {
		t.Fatalf("a subpackage's files were shipped")
	}
	t.Logf("cwd=%s hello=%q rules=%q", wd, a, b)
}
