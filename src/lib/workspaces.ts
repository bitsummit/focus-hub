export type WorkspaceListing = {
  id: string;
  name: string;
  is_personal: boolean;
  role: "owner" | "admin" | "member";
  project_id: string | null;
};

export type SharedProjectLocation = { workspace_id: string; project_id: string };
export type ApiRead = (path: string, init?: RequestInit) => Promise<any>;

export function withWorkspace(path: string, workspaceId: string) {
  const url = new URL(path, location.origin);
  url.searchParams.set("espacio", workspaceId);
  return url.pathname + url.search + url.hash;
}

export function sharedProjectPath(project: SharedProjectLocation) {
  return withWorkspace("/projects/" + encodeURIComponent(project.project_id), project.workspace_id);
}

export function invitationFromUrl() {
  return new URLSearchParams(location.hash.slice(1)).get("invitacion") ?? "";
}
