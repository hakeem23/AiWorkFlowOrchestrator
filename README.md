# AiWorkFlowOrchestrator

A desktop app for Windows and Mac that runs one piece of work through several AI models, step by step. You pick the model, the effort and the instructions of every step. The result of each step is a file, and the next steps can read it. Steps can run at the same time, use tools such as Jira and Gmail, work on code, ask you questions, and wait for your approval. A workflow starts when you press Run, or on a schedule.

## Install

You build the setup once, on a computer with [Node.js](https://nodejs.org) 24. First get the packages:

```powershell
npm install
```

### Windows

Build the setup. This takes about two minutes:

```powershell
npm run installer
```

Run `dist\AiWorkFlowOrchestrator-Setup-0.1.0.exe` on any computer with 64-bit Windows 10 or 11. It needs no administrator rights and no Node.js, puts the app into the Start menu and on the desktop, and opens it.

The setup is not signed. On another computer, Windows may therefore say that it protected your PC. Press **More info** and then **Run anyway**.

To update, run a newer setup. To remove the app, use **Settings > Apps** in Windows. Both keep your workflows, runs and connections.

### Mac

**Nobody has started the app on a Mac yet.** It was built and checked on Windows only. It is for Macs with an Apple chip (M1 or newer) and macOS 13 or newer.

Build the app, on Windows or on a Mac. The first time, this downloads Electron for macOS (121 MB):

```powershell
npm run zip:mac
```

1. Copy `dist/AiWorkFlowOrchestrator-Mac-0.1.0.zip` to the Mac, open it there, and move the app into the folder **Applications**.
2. A Mac only starts apps that are signed, and Windows cannot sign them. So run this once in the Terminal of the Mac. It removes the mark that macOS puts on downloaded files, and signs the app for this Mac:

   ```bash
   xattr -cr /Applications/AiWorkFlowOrchestrator.app && codesign --force --deep --sign - /Applications/AiWorkFlowOrchestrator.app
   ```

3. Open the app. macOS may ask for your password, because the app keeps its keys in the keychain. Pick **Always Allow**.

To update, quit the app, replace it, and run the same command again. To remove it, turn off **Open at login** under **Settings**, quit the app, and move it to the Trash. Both keep your workflows, runs and connections.

With this project and Node.js on the Mac, `npm install` and then `npm run installer:mac` make a normal disk image (.dmg) instead. The app in it is already signed for that Mac.

Workflows can move between Windows and Mac with **Export** and **Import**. Connections cannot, so add them again.

### Without installing

You can also use the app without installing it:

```powershell
npm start
```

## Start

1. Open **Models** and add a connection.
2. Open **Workflows**, press **New workflow**, and add steps with **+**. Or start with a template: **Jira ticket** or **Email replies**.
3. Press **Run**. The results appear under **Runs**, together with everything that waits for you.

| Connection | What it needs |
|---|---|
| Claude Code | [Claude Code](https://claude.com/claude-code) installed and signed in with `claude auth login`. Uses your Claude plan. |
| Claude API | An API key |
| Codex | [Codex](https://developers.openai.com/codex/cli) installed. The app opens the ChatGPT page where you sign in. Uses your ChatGPT plan. |
| OpenAI | An API key |
| Grok Build | [Grok Build](https://docs.grok.com/build/overview) installed. It opens the page where you sign in. Uses your Grok or X plan. |
| Grok API | An API key |
| DeepSeek | An API key |
| Qwen | A pay-as-you-go API key from Alibaba Cloud Model Studio, and the region where you made it. Alibaba does not allow the keys of its Coding Plan and Token Plan for workflows. |
| Ollama | [Ollama](https://ollama.com) running, with at least one model |

## What steps can do

- **Work at the same time.** In a step with branches, each branch does its own work, for example with another model. The next step starts when all branches are done, and can read all their results.
- **Take different ways.** A question decides how the run goes on, for example "Is it urgent?". Each answer has steps of its own. You answer it yourself, or an earlier step does.
- **Use tools.** On the **Tools** screen you connect Jira, Gmail, or any other service or program that offers tools over MCP. Then you add single tools to a step. Every tool has a rule: Allow, Ask me or Block. With Ask me, you see exactly what would be sent, you can correct the text, and nothing happens before you allow it. Sending an email always asks you.
- **Use skills.** A skill is know-how that you write once, for example how your emails sound. On the **Skills** screen you write your own, or add a folder with a `SKILL.md` file, the format that many AI tools use. Then you pick it for one step or for the whole workflow, with any model.
- **Remember things.** Under **Memory** you keep short notes that every step gets, for example your opening hours. Steps can suggest new notes, but only what you keep is remembered.
- **Work on code.** Pick a project folder under **Start**, and give a step the tools to read files, edit files or run commands. Every run works in its own folder on its own branch, made from your last commit, so your folder stays as it is. The app commits to that branch. It never pushes or merges.
- **Ask you questions.** Turn on **This step can ask me questions** in any step with a model. When something is unclear, the model asks and waits. You pick an answer, write your own, or leave the question open. Your answers are also saved as `your-answers.md`, which later steps can read.
- **Wait for you.** In an approval step you read a file, change it if you like, and approve it or send it back with notes.
- **Check earlier work.** A step can send the run back when it finds problems. After a few failed tries, it asks you.
- **End early.** A step can end the run when there is nothing to do, for example when there are no new emails.

Steps that edit files or run commands need a program for that on this computer: Codex for OpenAI models, and Claude Code for Claude, DeepSeek, Qwen and Ollama. Grok needs none with an API key, and only Grok Build with a plan. The commands of a step run with your rights on this computer, so read a command before you allow it.

### Try the Jira ticket template

1. On **Tools**, connect Jira. Your browser opens a page where you sign in.
2. Press **New workflow** and pick **Jira ticket** under **Start with**.
3. Pick the project folder under **Start**. It needs Git and at least one commit.
4. Press **Run** and enter a ticket, such as SHOP-123.

The workflow reads the ticket, writes a plan and waits for your approval. Then it writes the code, reviews it, and asks you before each change in Jira.

### Try the email template

1. On **Tools**, pick Gmail and follow the steps there. Google only lets in apps that somebody registered, so you register this one with your own account. You do that once, and it is free.
2. Press **New workflow** and pick **Email replies** under **Start with**.
3. Open **Memory** under **Start** and add what the replies need to know, such as your opening hours. On **Skills**, open `email-tone` and change how your emails should sound.
4. Press **Run**.

The workflow looks for new emails, drafts the replies, and shows you each one before it is sent. The card says who gets it and which email it answers, and warns you when someone gets it who was not part of that email, or when you already wrote in that conversation since. When everything works the way you like, turn on the schedule under **Start**.

Emails are written by strangers, and some try to give orders to AI models. Such an email cannot send anything by itself, because this app asks you every time, whatever a model says. But read the text before you allow it.

## Schedules

Under **Start**, a workflow can start every 5 or 15 minutes, every hour, or once a day. This only works while the app runs. If you close the window while a schedule is on, the app stays next to the clock of Windows, or in the menu bar of a Mac, and tells you when it needs you. To end it, right-click its icon there (on a Mac, click it) and pick **Quit**.

So that you do not have to open the app first, turn on **Start with Windows** under **Settings** (on a Mac, **Open at login**). The app then starts without its window, as an icon. Only the installed app can do this.

The very first run looks at the last 24 hours. Each later one looks for what is new since the last run that worked. So if some runs fail, for example without internet, nothing is missed. After three failed runs in a row, the app waits longer before each new try.

## Where your data is

- Workflows, skills, notes, runs and results are plain files in `C:\Users\<you>\AiWorkFlowOrchestrator`, or `/Users/<you>/AiWorkFlowOrchestrator` on a Mac. The code that runs write is there too, in the folder `code`.
- Connections and tool rules are in `%APPDATA%\AiWorkFlowOrchestrator`, or `~/Library/Application Support/AiWorkFlowOrchestrator` on a Mac. API keys and sign-ins are there too, encrypted by the system for your user. Codex and Grok Build keep their own sign-ins in the folders `codex` and `grok` there.
- An exported JSON file has the workflow and its skills. It never contains keys, sign-ins, project folders, notes or past runs.

To delete everything, first remove the Codex and Grok Build connections in the app, if you have them, so that these programs sign out. Then remove the app and delete these two folders.

## Development

| Command | What it does |
|---|---|
| `npm run dev` | Starts the app and reloads it when the code changes |
| `npm run typecheck` | Checks the types |
| `npm test` | Tests the engine, the files and the connections |
| `npm run test:app` | Builds the app and tests it by pressing its buttons, in windows outside the screen |
| `npm run installer` | Builds the setup for Windows, and the program itself in `dist\win-unpacked` |
| `npm run zip:mac` | Builds the app for Macs, on any computer |
| `npm run installer:mac` | Builds the disk image for Macs, only on a Mac |

The tests run on Windows. They talk to fake servers on this computer, so they need no key and cost nothing. Some of them start the real Claude Code, Codex or Grok Build program and are skipped when it is not installed.

Set `AIWF_DATA` to use another data folder. Set `AIWF_APP` to the path of a built program, and the app tests use that one.

The design is in [PLAN.md](PLAN.md) (Arabic).
