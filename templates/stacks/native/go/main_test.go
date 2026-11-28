// SPDX-License-Identifier: Apache-2.0
package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRoutes(t *testing.T) {
	root := httptest.NewRecorder()
	app(root, httptest.NewRequest(http.MethodGet, "/", nil))
	var body map[string]string
	if err := json.Unmarshal(root.Body.Bytes(), &body); err != nil || root.Code != http.StatusOK || body["message"] != "Ready to edit" {
		t.Fatalf("unexpected root response: %d %v %v", root.Code, body, err)
	}
	other := httptest.NewRecorder()
	app(other, httptest.NewRequest(http.MethodGet, "/other", nil))
	if other.Code != http.StatusNotFound {
		t.Fatalf("unexpected status: %d", other.Code)
	}
}
