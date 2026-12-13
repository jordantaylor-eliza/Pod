import { describe, expect, test } from 'bun:test';
import { pollGithubIssues } from './beat';

const issue = (id: number) => ({ id, number: id, title: 'Example', state: 'open', html_url: `https://github.com/acme/repo/issues/${id}`, updated_at: '2026-12-12T00:00:00Z' });

describe('GitHub issue polling', () => {
  test('paginates, filters pull requests, and overlaps cursor timestamps', async () => {
    const requests: URL[] = [];
    const fetcher = async (input: URL) => {
      const url = new URL(String(input)); requests.push(url);
      return requests.length === 1
        ? Response.json([issue(1), { ...issue(2), pull_request: {} }], { headers: { link: '<https://api.github.com/next>; rel="next"' } })
        : Response.json([issue(3)]);
    };
    const result = await pollGithubIssues({ owner: 'acme', repo: 'repo', cursor: '2026-12-11T00:00:00Z', fetch: fetcher });
    expect(result.issues.map(i => i.sourceId)).toEqual(['1', '3']);
    expect(result.cursor).toBe('2026-12-12T00:00:00.000Z');
    expect(requests[0]?.searchParams.get('since')).toBe('2026-12-10T23:59:59.000Z');
    expect(requests[1]?.searchParams.get('page')).toBe('2');
  });

  test('fails rather than returning a cursor on an API error or malformed data', async () => {
    await expect(pollGithubIssues({ owner: 'acme', repo: 'repo', fetch: async () => new Response('', { status: 403 }) })).rejects.toThrow('HTTP 403');
    await expect(pollGithubIssues({ owner: 'acme', repo: 'repo', fetch: async () => Response.json([{}]) })).rejects.toThrow('Invalid GitHub issue fields');
    await expect(pollGithubIssues({ owner: 'acme', repo: 'repo', fetch: async () => Response.json([issue(1)], { headers: { link: '<https://api.github.com/next>; next' } }) })).rejects.toThrow('pagination Link');
  });
});
