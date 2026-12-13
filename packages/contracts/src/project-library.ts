import { z } from "zod";
import type { Project } from "./index.js";

const key = z.string().min(1).max(150);
export const projectManagementSchema = z.object({
  id: key, projectId: key, revision: z.number().int().nonnegative(),
  archived: z.boolean(), deleted: z.boolean(), updatedAt: z.string().optional(), updatedBy: key.optional(),
}).strict();
export type ProjectManagement = z.infer<typeof projectManagementSchema>;
export const projectLibrarySchema = z.object({
  id: key, userId: key, revision: z.number().int().nonnegative(),
  categories: z.array(z.object({id: key, name: z.string().trim().min(1).max(40), collapsed: z.boolean(), projectIds: z.array(key).max(2000)}).strict()).max(50),
  uncategorized: z.array(key).max(2000), uncategorizedCollapsed: z.boolean(),
}).strict();
export type ProjectLibrary = z.infer<typeof projectLibrarySchema>;
export type ProjectLibrarySnapshot = {
  library: ProjectLibrary;
  projects: Array<{project: Project; management: ProjectManagement; canManage: boolean}>;
};
export const projectLibraryCommand = z.object({
  revision: z.number().int().nonnegative(),
  action: z.enum(["create_category", "rename_category", "delete_category", "assign", "remove_from_category", "set_categories", "order_project", "order_category", "collapse"]),
  name: z.string().trim().min(1).max(40).optional(), categoryId: key.nullable().optional(),
  projectIds: z.array(key).max(500).optional(), categoryIds: z.array(key).max(50).optional(), projectId: key.optional(), beforeId: key.nullable().optional(),
  direction: z.enum(["up", "down"]).optional(), collapsed: z.boolean().optional(),
}).strict();
export type ProjectLibraryCommand = z.infer<typeof projectLibraryCommand>;
