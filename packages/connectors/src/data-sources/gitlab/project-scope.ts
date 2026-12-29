import type { ConnectorConfig } from '../../registry';
import { requestRejected } from '../../request-rejection';

type Catalog = ConnectorConfig['repositories'];

/** Look up a project ID or full path in the synchronized catalog, giving its full path. */
async function findProject(catalog: Catalog, requested: string): Promise<string | null> {
  const normalized = requested.trim().toLowerCase();
  const matches = (await catalog?.search(requested, 50)) ?? [];
  const exact = matches.find(
    (candidate) =>
      candidate.fullName.toLowerCase() === normalized ||
      candidate.repositoryId === requested.trim(),
  );
  return exact?.fullName ?? null;
}

/** Resolve a project ID or full path to its full path, refusing one outside the synchronized catalog. */
export async function catalogProject(catalog: Catalog, requested: string): Promise<string> {
  const found = await findProject(catalog, requested);
  if (!found)
    throw requestRejected(
      'gitlab connector: project is outside the synchronized group catalog',
      'project is not in the synchronized catalog; find it with search_projects',
    );
  return found;
}

function decodeReference(reference: string): string | null {
  try {
    return decodeURIComponent(reference);
  } catch {
    return null;
  }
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
  const trimmed = path.replace(/^[\\/]+/, '');
  if (!trimmed.startsWith('projects/')) return path;
  const named = trimmed.slice('projects/'.length);
  const own = await catalogProject(catalog, requested);

  // An unencoded full path spans several segments, so it is matched before splitting off the first.
  let length = own.length;
  const literal =
    named.slice(0, length).toLowerCase() === own.toLowerCase() &&
    /^(?:[/?]|$)/.test(named.slice(length));
  if (!literal) {
    const reference = /^[^/?]*/.exec(named)![0];
    const decoded = decodeReference(reference);
    if (decoded === null || (await findProject(catalog, decoded)) !== own)
      throw requestRejected(
        'gitlab connector: path names another project',
        `path names a project other than ${requested}; give path relative to the project, for example "jobs" or "pipelines/123/jobs"`,
      );
    length = reference.length;
  }

  const rest = named.slice(length);
  if (/^\/*(?:\?|$)/.test(rest))
    throw requestRejected(
      'gitlab connector: path has nothing beneath the project',
      'give a path beneath the project, for example "jobs"',
    );
  return rest.slice(1);
}
