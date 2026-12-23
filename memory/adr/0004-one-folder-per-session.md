# 0004 · Store each session in its own folder (2026-12-24)

A session's compression state lives in one folder, grouped by project. Deleting the folder deletes the session, by
hand, by command or by expiry after a configurable number of unused days.

**Rejected:** one database for all sessions, because billion-context's reached 1.2 GB with no practical way to find
or remove one session. Deleting at session end, because a resumed session would lose its compression.
**Consequences:** listing sessions reads many folders, so the overview needs a small metadata file in each. No index
may hold data that outlives its session.
