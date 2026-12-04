import { indexDbPath } from './paths.js';
import { activeGeneration, type Generation } from '../storage/generation.js';

/** Global index.db path for a project, or the active imported generation's index. */
export function resolveIndexDb(root: string, projectId: string, active: Generation | null | undefined = activeGeneration(root)): string {
  return active ? active.indexPath : indexDbPath(projectId);
}
