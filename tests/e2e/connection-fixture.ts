import { expect, type Page } from "@playwright/test";
// Explicit owner setup for legacy workflow regression; new projects have no implicit grants.
export async function grantTestConnections(page: Page, projectName: string) {
  const session = await (await page.request.get("/api/session")).json();
  const projects = await (await page.request.get("/api/projects")).json();
  const project = projects.find((p: any) => p.name === projectName);
  const connections = await (await page.request.get("/api/connections")).json();
  for (const c of connections) {
    const result = await page.request.post(`/api/connections/${c.id}/update`, { headers: {"x-relay-csrf":session.csrf}, data:{projectIds:[...new Set([...(c.projectIds??[]),project.id])]} });
    expect(result.ok()).toBe(true);
  }
}
