# ControlTrace — Gate 0 Platform Spike Results

**Date:** 2026-12-10  
**Site:** `mohanonnly.atlassian.net` (`cloudId`: `e1cb7d2f-e563-4888-9d72-14eb49288621`)  
**UI Decision:** Custom UI (Vite + React + TypeScript in `static/ui`) for the main `jira:projectPage`; UI Kit reserved for `jira:issuePanel` in P1.

## Verified Checks (10 / 10 Passed)

| Check | Endpoint / API | Result | Notes |
| :--- | :--- | :--- | :--- |
| KVS round-trip | `@forge/kvs` (`ct:{siteId}:...`) | Pass | Strict read-after-write verified |
| List projects | `GET /rest/api/3/project/search` | Pass | 200 OK (`KAN`) |
| Permissions check | `GET /rest/api/3/mypermissions` | Pass | `CREATE_ISSUES` & `LINK_ISSUES` confirmed |
| Create metadata & links | `/rest/api/3/issue/createmeta/{key}/issuetypes`, `/issueLinkType` | Pass | `Task` (`10003`), `Bug` (`10006`), `Relates` present |
| Bounded JQL search | `POST /rest/api/3/search/jql` | Pass | 200 OK, token paging (`nextPageToken`, no `total`) |
| Create Jira issues | `POST /rest/api/3/issue` (`asUser`) | Pass | Created `KAN-1`, `KAN-2` |
| Link issues & transitions | `POST /rest/api/3/issueLink`, `/transitions` | Pass | 201 Created; `Done` transition (`41`, category `done`) |
| Confluence spaces | `GET /wiki/api/v2/spaces` | Pass | Personal space returned first; UI must let user pick team space (`SD`) |
| Confluence page write/read | `POST/GET /wiki/api/v2/pages` (`asUser`) | Pass | Created & read page `1179650` |
| Async queue round-trip | `@forge/events` v2 (`consumer` + `Queue`) | Pass | Consumed in ~1.8s via `event.body` |

## Active Minimal Scopes
`storage:app`, `read:jira-work`, `write:jira-work`, `read:jira-user`, `read:space:confluence`, `read:page:confluence`, `write:page:confluence`, `read:label:confluence`, `write:label:confluence`.