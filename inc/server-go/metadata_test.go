package main

import (
	"reflect"
	"testing"
)

func TestDocumentMetadataWithUnmaterializedSignals(t *testing.T) {
	content := `{"title":" Example ","description":"two\nlines","head":{"text":"head"},"parameterTables":{"ids":["table-a"]},"signal":[{"scope":{"samples":[1,2,3,null]}}]}`
	title, description, links, err := documentMetadata(content, "fallback")
	if err != nil || title != "Example" || description != "two\nlines" ||
		!reflect.DeepEqual(links, map[string]any{"ids": []any{"table-a"}}) {
		t.Fatalf("metadata changed: %q %q %#v %v", title, description, links, err)
	}
	title, _, _, err = documentMetadata(`{"title":{},"head":{"text":" Header "}}`, "fallback")
	if err != nil || title != "Header" {
		t.Fatalf("head fallback changed: %q %v", title, err)
	}
	for _, invalid := range []string{`null`, `[]`, `"text"`, `{"signal":[{"scope":{"samples":[1,]}}]}`} {
		if _, _, _, err := documentMetadata(invalid, "fallback"); err == nil {
			t.Fatalf("invalid document accepted: %s", invalid)
		}
	}
}

func TestDocumentMetadataCaptionRuns(t *testing.T) {
	for _, tc := range []struct{ content, title, note string }{
		{`{"head":{"text":["tspan",{"fill":"blue"}," 计数 ",18446744073709551615,["tspan","! "]]},"description":["tspan","值=",5.30,"\n",-0]}`, "计数 18446744073709551615!", "值=5.30\n-0"},
		{`{"title":" Name ","head":{"text":"unused"},"describe":["备注",["tspan",{},1e-400]]}`, "Name", "备注1e-400"},
		{`{"head":{"text":0},"description":"","describe":"unused"}`, "0", ""},
		{`{"head":{"text":["tspan",{}]},"description":null,"describe":"unused"}`, "fallback", ""},
	} {
		title, note, _, err := documentMetadata(tc.content, "fallback")
		if err != nil || title != tc.title || note != tc.note {
			t.Errorf("%s: got %q %q %v, want %q %q", tc.content, title, note, err, tc.title, tc.note)
		}
	}
}
