# Admin completeness audit — December 5, 2026

Baseline: a7fd0146a45b999db1ad04e400aef99767c60d52. This is an implementation/API audit, not a claim of authenticated local browser acceptance. Source inventory: model.js defines 26 areas; ui.js appends Scene editor and Canon. There are 28, including 16 content-kind areas.

## Tab-by-tab classification

F = functional read/write implementation; R = read-only-by-design (or an explicitly local preference/viewer); P = partial implementation; S = unavailable placeholder. F means source and automated seams are wired, not that a local authenticated E2E walk was performed here.

| Tab | Before | After | Backing and boundary |
| --- | --- | --- | --- |
| The maker’s desk | R | R | Snapshot, immutable-genesis/mirror overview; never a save action. |
| Stat bases | P | F | Open living editor → scoped revision-safe definitions CRUD; legacy rehearsals remain explicitly memory-only. |
| Races & adjustments | P | F | Same CRUD, birth-race scope. |
| Classes & adjustments | P | F | Same CRUD, birth-class scope. |
| Character slots | P | F | Same CRUD, character-slots scope; existing characters are not deleted by policy edits. |
| Curated swatches | P | F | Same CRUD, creator-palette scope. |
| Race skin palettes | P | F | Same CRUD, creator-skin scope. |
| Hair styles | P | F | Same CRUD, creator-hair scope; no new geometry implementation is fabricated. |
| Initial clothing colors | R | F | Same CRUD, creator-look scope. |
| Review drafts | P | R | Exact old/new rehearsal comparison, discard, working Canon handoff. Retired SQL approval button removed. |
| Accounts & access | F | F | Existing authenticated account lists/create-player; create-admin remains founder-only. |
| Name rules | S | R | Displays authoritative account policy; changing naming validators remains a code change, not a fake runtime setting. |
| Sessions & origins | S | R | GET /admin/configuration plus real refresh; startup lifetime/capacity/origin policy is intentionally not mutable mid-session. |
| Server & storage | S | R | Same safe live configuration projection; no environment, DB paths or private saves are exposed. |
| Abilities | P | F | Scoped definitions CRUD, including first creation on an empty shelf. |
| Factions | P | F | Scoped definitions CRUD including faction-* kinds. |
| Items | P | F | Scoped definitions CRUD, including empty shelves. |
| Mounts | P | F | Same CRUD. |
| NPCs | P | F | Same CRUD. |
| Pets | P | F | Same CRUD. |
| Skills | P | F | Same CRUD. |
| Talents | P | F | Scoped definitions CRUD including talent-* kinds. |
| Framework systems | R | R | Real snapshot system inventory; system code is not a runtime-policy editor. |
| World & saved state | S | S | Explicit not-yet state, no fake controls. No safe admin world-selection/backup/migration contract exists; never export the private save DB to make a viewer look useful. |
| First Light & sound | S | S | Explicit not-yet admin controls, no fake controls. Presentation/creator designs remain untouched and background sound stays off. |
| Panel preferences | F | F | Real browser-local theme persistence; no server needed. |
| Scene editor | F | F | Existing scene CRUD/playtest/appearance library; now isolated from shell loading and supplied a public snapshot from the configured API. |
| Canon | F | F | Existing generic kind/id/JSON CRUD; repaired busy locks, discard cancellation and identity-only dirty tracking. |

## API and panel machinery

The one new surface is **GET /admin/configuration**: admin-only, exact-origin guarded, expiry checked, no-store, closed projection of sessionLifetimeMs, maxSessions, allowedOrigins, listener host/actual port, editable:false and canon adoption messaging. POST/PUT/DELETE are refused with 405. It cannot change live settings or dump environment/private storage.

Content areas reuse existing /admin/canon/definitions GET/POST and /admin/canon/definitions/{kind}/{id} DELETE, not new write authorities. Existing bearer/origin gates, post-body session rechecks, validation 400, conflicts 409, protected genesis identities and explicit owner-created deletion confirmation remain. Public definitions/scenes/appearances stay separate from private account and saved-world storage. JSON editing validates structure; runtime consumers may impose additional constraints. Back up public living.sqlite and scenes.sqlite separately from private server storage.

Sign-in retains the explicit HTTP(S) origin parser, omit credentials, redirect refusal, in-memory bearer and safe text rendering. Every request is bounded. Expiry clears local state; 401 revocation does likewise. Logout clears local credentials even offline. Every API-dependent tab has the same disconnected guidance and local-run link; sign-in itself explains Pages is a shell, not a server. No sample data pretends to be a successful response.

Scene dependencies are dynamically isolated: an unreachable canonOrigin or a renderer failure cannot prevent the sign-in shell and generic editors from importing. Scene sessions pull /canon/definitions from the same configured API. Existing canonOrigin per-load behavior remains for runtime consumers; no hot reload is implied. Clients adopt on fresh load; the running server/world adopts on restart. The CSP keeps 'wasm-unsafe-eval' for bundled SQLite without adding unsafe-eval or widening renderer permissions. Three.js stays in the admin viewport and existing play code.

## Judgments for owner overrule

1. Reuse explicit generic JSON editors rather than duplicate 16 write protocols or invent game content. Each content tab's Open living editor is a real action; the older seven rehearsals remain clearly previews.
2. Review is a viewer/handoff, not a resurrected genesis writer. Legacy pure-model compatibility tests remain, but the panel never calls its retired writer.
3. Naming validators and listener/origin/session configuration are code/startup policy. Configuration is live-readable, deliberately not editable mid-session.
4. World backup/migration/selection and admin presentation tooling remain explicitly not yet available. These are not claimed as working tools; disabled fake forms/buttons were removed. A future leg can design safe contracts without exposing private DB contents or redesigning shipped presentation.
5. Full authenticated E2E and WebGL interaction require local owner acceptance. No shell, local launch, credentials or billable Codespaces were used in this leg.

## Exact local acceptance

1. With Node 24.x at the committed main checkout, run: NODE_ENV=development RPG_DEV_ADMIN=1 node server/local-admin.js
2. Open https://thefoundationsofgaming.github.io/the-rpg-foundation/admin/ . Use Server API origin http://127.0.0.1:8787 and development username tAdmin with its locally configured password. This is server admin sign-in, not GitHub Google sign-in.
3. Visit all 28 tabs listed above. On every one of the 16 content tabs, click Open living editor. Open an existing row, change JSON, explicitly save, reload and verify revision. Create a disposable maker-owned ID on an empty shelf, reload, then delete with confirmation. Genesis deletion must stay disabled. Do not damage shipped content merely to test; back up public canon first.
4. Click hard: Canon and content-editor New/Open/Save/Reload/Delete; dirty row and kind switches with Cancel; simultaneous editors/two browser windows to force a stale-revision 409; malformed JSON; API offline during a request; no automatic write retries. Existing identity inputs must lock. Close/logout while a read is pending and ensure no late repaint.
5. Accounts: refresh, create a disposable player, verify duplicate errors; ordinary admin must not create an admin, founder-only creation must remain restricted. Do not repeat an uncertain creation until the refreshed list settles it.
6. Sessions & origins and Server & storage: Refresh startup configuration must show actual configured values, not defaults; changing startup options requires restart. Names and systems are honest viewers. Review must compare/discard rehearsals and its Canon handoff must navigate. World & saved state and First Light & sound must explain unavailable tools, not offer fake actions.
7. Scene editor: create/open/save/rename/delete a disposable scene, select/place/move/rotate, change numeric fields and spawn, wire existing behavior, test saved-traveler assignment and playtest movement/Escape. Dressing room: create/edit/save/open/duplicate/rename/delete appearance; assign explicitly and confirm pinned looks. Force 409 in a second window. Confirm renderer teardown on logout and that no creator records are written.
8. Switch light/dark, reload and check preference. Test expiry/revocation and offline logout. Open without an API and with a bad canonOrigin; sign-in/help/28-tab DOM must remain available, never a fake connected state. Restart server and fresh-load clients after changing living definitions; running worlds must not silently hot-reload.

No src/, docs/runtime/src/, canon SQL, vendor, workflows, parity guard, creator, First Light, Night Grove or First Steps files changed. README is unchanged (append-only law preserved).
