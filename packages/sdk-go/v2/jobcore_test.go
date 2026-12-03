package v2

import "testing"

const validJobID = "45463597-20b7-4af7-b3b3-f5fb778203ab"

var invalidJobIDs = []string{
	"",
	"job-id",
	"..",
	"../upload",
	"../../v1/history",
	validJobID + "/../../v2/upload",
	validJobID + "/file",
	validJobID + "?x=1",
	validJobID + "#x",
	validJobID + "%2F..",
	" " + validJobID,
	validJobID + "\n",
	"/etc/passwd",
	"https://attacker.example/x",
	"//attacker.example/x",
}

func TestValidateJobIDAcceptsUUID(t *testing.T) {
	for _, id := range []string{validJobID, "45463597-20B7-4AF7-B3B3-F5FB778203AB"} {
		if err := ValidateJobID(id); err != nil {
			t.Errorf("ValidateJobID(%q) = %v, want nil", id, err)
		}
	}
}

func TestBuildJobEndpoints(t *testing.T) {
	c := &JobCore{BasePath: "/v2/live", Kind: "Live"}
	if got, err := c.BuildJobEndpoint(validJobID); err != nil || got != "/v2/live/"+validJobID {
		t.Fatalf("BuildJobEndpoint = %q, %v", got, err)
	}
	if got, err := c.BuildJobFileEndpoint(validJobID); err != nil || got != "/v2/live/"+validJobID+"/file" {
		t.Fatalf("BuildJobFileEndpoint = %q, %v", got, err)
	}
	for _, id := range invalidJobIDs {
		if err := ValidateJobID(id); err == nil {
			t.Errorf("ValidateJobID(%q) = nil, want error", id)
		}
		if got, err := c.BuildJobEndpoint(id); err == nil {
			t.Errorf("BuildJobEndpoint(%q) = %q, want error", id, got)
		}
		if got, err := c.BuildJobFileEndpoint(id); err == nil {
			t.Errorf("BuildJobFileEndpoint(%q) = %q, want error", id, got)
		}
	}
}
