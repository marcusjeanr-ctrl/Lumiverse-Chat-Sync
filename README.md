# Chat Sync to GitHub

Pushes your Lumiverse chats to a private GitHub repo as readable Markdown, so
ChatGPT or Codex can read them.

- Each chat has one file: `chats/<chat-name>-<id>.md`. Renaming the chat keeps
  the same file (the title inside it updates)
- The most recently pushed chat is also copied to `chats/latest.md`
- Auto-push runs once the chat has been quiet (default 10 seconds)
- The AI's hidden thinking is left out, to keep files small enough to upload
- **Push this chat now** button in the drawer tab

## Setup

1. On GitHub, create a **private** repo for the chats (e.g. `lumiverse-chats`).
   Tick "Add a README" so it has a `main` branch.
2. Make a fine-grained token: GitHub → Settings → Developer settings →
   Fine-grained tokens → Generate. Repository access: *Only select
   repositories* → your chats repo. Permissions: **Contents: Read and write**.
3. Install this extension in Lumiverse from its GitHub URL, enable it, and
   grant **cors_proxy** and **generation** (admin approval needed).
4. Open the **Chat Sync** drawer tab, enter the repo (`owner/name`), paste the
   token, and Save. The token is kept in Lumiverse's encrypted secret store.

## Permissions

| Permission | Why |
| --- | --- |
| `chats` | Find the chat you have open, and notice new replies for auto-push |
| `chat_mutation` | Read the chat's messages (Lumiverse puts message reading under this one; nothing is changed) |
| `generation` | Extra signal that an AI reply finished |
| `cors_proxy` | Send the file to api.github.com |
| `ui_panels` | The drawer tab |

## SillyTavern

The same repo also installs in SillyTavern: **Extensions → Install extension**,
paste this repo's URL, then reload the page. Steps 1 and 2 above are the same;
enter the repo and token under **Extensions → Chat Sync to GitHub**.

- **Push chat to GitHub** is also in the wand menu.
- The token is saved on your SillyTavern server with your other API keys, so you
  enter it once and every browser can use it. Older SillyTavern versions can't do
  this; there it is kept, unencrypted, in the browser you entered it in.
- Limit the token to the chats repo: other extensions can also use it for requests
  to GitHub.
- Auto-push runs only while SillyTavern is open in a browser.
