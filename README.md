# Chat Sync to GitHub

Keeps your roleplay chats in a private GitHub repo, so ChatGPT or Codex can read
them. Works in **SillyTavern** and **Lumiverse**, with any character card.

- Every card gets its own directory, named after a permanent ID. Two cards with
  the same name never mix.
- New cards, chats, branches, continuations, renames, edits and swipes are picked
  up by themselves. Anything that happened while it was off is caught up at start.
- Only the card you played is updated.
- Only accepted messages are saved: no rejected swipes, no hidden thinking.
- It only reads from the app. Cards, prompts and chats are never changed.

## What the repo looks like

```
characters.json                  every card and its ID
README.md                        the same as a table
characters/<id>/manifest.json    the card and its current chat
characters/<id>/chats.json       all chats: names, branches, continuations
characters/<id>/continuity.json  what to read, in order, plus the latest messages
characters/<id>/chats/<id>.md    one transcript per chat
```

A branch file holds only what differs from its parent, and says which messages to
read there first. If the parent changes later, the branch keeps its own history.

A *continuation* is a new chat that opens by pasting the state of an earlier one.
It is recognised by the repeated text, so it works with any card's save format.

Deleting a chat or card in the app only marks it as deleted here.

## Setup

1. On GitHub, create a **private** repo and tick "Add a README".
2. Make a fine-grained token: Settings → Developer settings → Fine-grained tokens.
   Repository access: only that repo. Permissions: **Contents: Read and write**.
3. Install this repo's URL as an extension.
   - **SillyTavern:** Extensions → Install extension, then reload. Settings are
     under Extensions → Chat Sync to GitHub.
   - **Lumiverse:** install it, grant the permissions, open the Chat Sync tab.
4. Enter the repo, paste the token, Save. New cards need no setup.

SillyTavern keeps the token on its server, so every browser can use it. Older
versions can't; there it stays, unencrypted, in the browser you entered it in.
Limit the token to the chats repo: other extensions can use it too.

In Lumiverse, `characters` is optional: without it, a card appears once it has a
chat. `chat_mutation` is only used to read messages.

## Development

`src/core.js` is shared. `sillytavern/index.js` runs as it is; `npm run build`
bundles `src/lumiverse.js` into `dist/backend.js`. `npm test` runs the tests.
