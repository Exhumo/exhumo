// Package pkg reads fixtures relative to its package directory, as many real tests do (testdata/, config files).
package pkg

import "os"

func Load(name string) (string, error) { b, err := os.ReadFile(name); return string(b), err }
