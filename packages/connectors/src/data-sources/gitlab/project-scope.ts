import type { ConnectorConfig } from '../../registry';
import { requestRejected } from '../../request-rejection';

type Catalog = ConnectorConfig['repositories'];

/** Resolve a project ID or full path to its full path, refusing one outside the synchronized catalog. */
export async function catalogProject(catalog: Catalog, requested: string): Promise<string> {
  const normalized = requested.trim().toLowerCase();
  const matches = (await catalog?.search(requested, 50)) ?? [];
  const exact = matches.find(
    (candidate) =>
      candidate.fullName.toLowerCase() === normalized ||
      candidate.repositoryId === requested.trim(),
  );
  if (!exact)
    throw requestRejected(
      'gitlab connector: project is outside the synchronized group catalog',
      'project is not in the synchronized catalog; find it with search_projects',
    );
  return exact.fullName;
}

/**
 * The investigator often writes the full REST path. A leading `projects/<ref>/` naming the same
 * project is dropped, since sending it doubled the prefix and GitLab answered 404. One naming
 * another project is refused, because a request cannot leave its project.
 */
export async function projectRelativePath(
  catalog: Catalog,
  requested: string,
  path: string,
): Promise<string> {
  const match = /^[\\/]*projects\/([^/?]+)\/(.*)$/s.exec(path);
  if (!match) return path;
  let named: string | null = null;
  try {
    named = await catalogProject(catalog, decodeURIComponent(match[1]!));
  } catch {
    // An unknown or malformed reference is refused below.
  }
  if (named !== (await catalogProject(catalog, requested)))
    throw requestRejected(
      'gitlab connector: path names another project',
      `path names a project other than ${requested}; give path relative to the project, for example "jobs" or "pipelines/123/jobs"`,
    );
  return match[2]!;
}
