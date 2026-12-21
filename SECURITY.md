# Security

unwreck stores copies of your project files on your own machine, in its data folder (`unwreck status` shows where). Nothing is sent anywhere: unwreck makes no network requests.

Things to know:

- Snapshots include small `.env` files even when they are gitignored, so that losing one can be undone. They are stored with your user's file permissions in the data folder. Delete the data folder to remove all snapshots.
- unwreck flags commands it can't undo (database drops, cloud deletes, force-pushes). Flagging is a heuristic, not a security boundary. Set `"blockRisky": true` in `config.json` to have agents' risky commands denied instead.

## Reporting a vulnerability

Please report security problems privately through GitHub's "Report a vulnerability" button on the repository's Security tab, not in a public issue. We aim to reply within 3 days.
