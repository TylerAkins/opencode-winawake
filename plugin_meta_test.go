package main

import (
	"os"
	"strings"
	"testing"
)

func TestPluginFilesExist(t *testing.T) {
	required := []string{
		"package.json",
		"index.mjs",
		"lib/winawake.mjs",
		"README.md",
		"LICENSE",
		"CONTRIBUTING.md",
		".github/workflows/ci.yml",
		".github/workflows/release.yml",
	}
	for _, name := range required {
		if _, err := os.Stat(name); err != nil {
			t.Fatalf("required file missing: %s (%v)", name, err)
		}
	}
}

func TestPluginContainsRequiredBehavior(t *testing.T) {
	b, err := os.ReadFile("lib/winawake.mjs")
	if err != nil {
		t.Fatalf("read lib/winawake.mjs: %v", err)
	}
	s := string(b)
	checks := []string{
		"SetThreadExecutionState",
		"ES_SYSTEM_REQUIRED",
		"ES_CONTINUOUS",
		"StartTime",
		"session.execution.started",
		"session.execution.succeeded",
		"session.execution.failed",
		"session.execution.interrupted",
		"session.deleted",
		"location.shutdown",
	}
	for _, c := range checks {
		if !strings.Contains(s, c) {
			t.Fatalf("expected %q in lib/winawake.mjs", c)
		}
	}
	if strings.Contains(s, "ES_DISPLAY_REQUIRED") {
		t.Fatalf("lib/winawake.mjs must not request ES_DISPLAY_REQUIRED")
	}
}

func TestPackageName(t *testing.T) {
	b, err := os.ReadFile("package.json")
	if err != nil {
		t.Fatalf("read package.json: %v", err)
	}
	if !strings.Contains(string(b), "\"name\": \"opencode-winawake\"") {
		t.Fatalf("package.json missing expected name")
	}
}
