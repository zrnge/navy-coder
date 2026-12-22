const TOOLS = [
  {
    name: 'remember',
    description: 'Persist an important fact about this project to long-term memory. Navy will recall this in every future session on this project. Use it for tech stack, conventions, key files, recurring patterns, constraints, or anything a future AI session should know.',
    parameters: {
      type: 'object',
      properties: {
        fact: { type: 'string', description: 'The fact to remember. Write it as a concise, self-contained sentence.' }
      },
      required: ['fact']
    }
  },
  {
    name: 'forget',
    description: 'Remove facts from project memory: every saved fact containing the keyword. Use a keyword specific to the facts that are wrong or outdated. Removing ALL facts (no keyword, or one that matches everything) asks the user first.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword to match against memories to delete. Omitting it asks the user to clear everything.' }
      },
      required: []
    }
  },
  {
    name: 'read_file',
    description: 'Read a file. Always call this before editing a file you have not seen yet. Without start/end it returns the whole file (a very large one is truncated, and says so); pass start and end (1-indexed, inclusive) to read just those lines - for a big file, or to continue after a truncated read. Read in large ranges (500-1500 lines): every call is a round trip.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or workspace-relative file path.' },
        start: { type: 'number', description: 'Optional: first line to read (1-indexed, inclusive).' },
        end: { type: 'number', description: 'Optional: last line to read (inclusive). Omit to read to the end.' }
      },
      required: ['path']
    }
  },
  {
    name: 'read_lines',
    description: 'Read a range of lines from a file (1-indexed, both ends inclusive). Use this to inspect a specific section without loading the whole file, or to continue after read_file reported a truncated file. Read in LARGE ranges (500-1500 lines at a time) — every call costs a full round-trip, so covering a file in 200-line chunks wastes several turns. Ranges are inclusive, so continue from the previous end + 1 (e.g. 1-800, then 801-1600) rather than repeating the boundary line.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path.' },
        start: { type: 'number', description: 'First line to read (1-indexed, inclusive).' },
        end: { type: 'number', description: 'Last line to read (1-indexed, inclusive). Omit to read to end of file.' }
      },
      required: ['path', 'start']
    }
  },
  {
    name: 'write_file',
    description: 'Create a new file or completely overwrite an existing file with new content. Use this when you need to replace most of the file or create it from scratch. Prefer apply_edit for targeted changes.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or workspace-relative file path.' },
        content: { type: 'string', description: 'Full content to write to the file.' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'list_files',
    description: 'List files and directories at a given path. Use this to explore the project layout.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or workspace-relative directory path.' },
        maxDepth: { type: 'number', description: 'How many directory levels deep to list (default 1).' },
        folder: { type: 'string', description: 'Optional: target a specific open workspace folder by path or name, in a multi-root workspace. A relative `path` is then resolved against that folder instead of the active project. Omit to use the active project.' }
      },
      required: ['path']
    }
  },
  {
    name: 'search_files',
    description: 'Search for literal text or a regex pattern across all project files. Returns matching file paths and snippets.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text or regex to search for.' },
        folder: { type: 'string', description: 'Optional: target a specific open workspace folder by path or name, in a multi-root workspace. Omit to search the active project.' }
      },
      required: ['query']
    }
  },
  {
    name: 'delete_file',
    description: 'Delete a file or directory (moved to the OS Recycle Bin / Trash, recoverable there). The user is asked to confirm unless auto-approve is on. Use with caution.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to delete.' }
      },
      required: ['path']
    }
  },
  {
    name: 'rename_file',
    description: 'Rename or move a file/directory within the workspace. Creates missing target directories. Fails if the destination already exists. Much safer than read + write + delete for moves.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Current file path.' },
        to:   { type: 'string', description: 'New file path (may be in a different directory).' }
      },
      required: ['from', 'to']
    }
  },
  {
    name: 'edit_line',
    description: 'Replace the content of a single line in a file (1-indexed). Faster than apply_edit for single-line changes.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path.' },
        line: { type: 'number', description: 'Line number to replace (1-indexed).' },
        content: { type: 'string', description: 'New content for that line (without trailing newline).' }
      },
      required: ['path', 'line', 'content']
    }
  },
  {
    name: 'delete_line',
    description: 'Delete a single line from a file (1-indexed).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path.' },
        line: { type: 'number', description: 'Line number to delete (1-indexed).' }
      },
      required: ['path', 'line']
    }
  },
  {
    name: 'insert_after_line',
    description: 'Insert one or more lines of text after a given line number (1-indexed). Use line 0 to insert before the first line.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path.' },
        line: { type: 'number', description: 'Insert after this line (1-indexed). Use 0 to prepend.' },
        content: { type: 'string', description: 'Text to insert (may contain newlines for multiple lines).' }
      },
      required: ['path', 'line', 'content']
    }
  },
  {
    name: 'apply_edit',
    description: 'Apply a precise SEARCH/REPLACE edit to a file. The search string must match the file content exactly (character-for-character, including whitespace and line endings). Keep search as SHORT as possible — only the exact lines that change plus the minimum surrounding context needed to make the match unique. Never pass an entire function or file as the search string when just a few lines actually change. Use write_file only when you truly need to replace most of the file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or workspace-relative file path.' },
        search: { type: 'string', description: 'Exact text to find in the file.' },
        replace: { type: 'string', description: 'Text to replace the search match with.' }
      },
      required: ['path', 'search', 'replace']
    }
  },
  {
    name: 'run_command',
    description: 'Run a shell command — to build, test, lint or type-check, to check whether a tool is installed, or to run anything the task needs. Use it to verify your own changes, not only when asked. Never use this to write files — use write_file or apply_edit instead.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run.' },
        timeout: { type: 'number', description: 'Timeout in milliseconds (default 30000).' }
      },
      required: ['command']
    }
  },
  {
    name: 'git',
    description: 'Read the git state of the project. action "status": staged, unstaged and untracked files. "diff": the working-tree diff (path to limit it to one file, staged=true for the index). "log": the last `count` commits (default 10). "blame": who last changed each line of `path` (startLine/endLine to limit it). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'log', 'blame'], description: 'What to read.' },
        path: { type: 'string', description: 'For diff (optional) and blame (required): the file.' },
        staged: { type: 'boolean', description: 'For diff: the staged (index) diff instead of the working tree.' },
        count: { type: 'number', description: 'For log: how many commits (default 10).' },
        startLine: { type: 'number', description: 'For blame: first line (1-indexed).' },
        endLine: { type: 'number', description: 'For blame: last line.' }
      },
      required: ['action']
    }
  },
  {
    name: 'git_status',
    description: 'Show the current git status: staged, unstaged, and untracked files.',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'git_diff',
    description: 'Show a git diff. Pass a file path to diff a specific file, or leave empty for the full working-tree diff.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional file path to diff.' },
        staged: { type: 'boolean', description: 'If true, show staged (index) diff instead of working tree.' }
      },
      required: []
    }
  },
  {
    name: 'git_log',
    description: 'Show the last N git commits with their messages and authors.',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'number', description: 'Number of commits to show (default 10).' }
      },
      required: []
    }
  },
  {
    name: 'get_diagnostics',
    description: 'Read the errors and warnings VS Code shows in its Problems panel — TypeScript errors, lint findings, anything an installed language extension reports. By default for one file (the one named, or the active editor). With scope "workspace" it reads the WHOLE panel across the project, grouped by file, worst first — the quickest way to find what the editor already knows is broken. The panel covers only what language extensions have analysed (usually the open files), so for the whole project also run its own checker with run_command. NOTE: this only reports what an installed language extension found — nothing for a language with no extension installed, which is NOT the same as valid. Use check_syntax when you need a definitive answer for a file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'A file to read diagnostics for (omit for the active file). With scope "workspace", a folder to narrow the panel to.' },
        scope: { type: 'string', description: '"file" (default) or "workspace" for the whole Problems panel.' },
        severity: { type: 'string', description: 'For the workspace: "error", "warning" (errors and warnings, the default) or "all".' }
      },
      required: []
    }
  },
  {
    name: 'check_syntax',
    description: 'Independently verify that a file actually parses, without relying on any VS Code language extension being installed. Uses a real parser/compiler for the language (JSON parsed directly, JavaScript via "node --check", Python/TypeScript/Go/Rust/etc. via their own toolchain if installed). Clearly distinguishes "valid", "syntax error" (with line numbers), and "could not verify" — never reports a file as clean just because no checker was available. Use this after writing or editing a file when get_diagnostics returns nothing, and always for JSON/config files.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to syntax-check.' }
      },
      required: ['path']
    }
  },
  {
    name: 'fetch_url',
    description: 'Fetch the text content of a URL. Use for reading documentation, API specs, or any web page.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL to fetch.' }
      },
      required: ['url']
    }
  },
  {
    name: 'get_terminal_output',
    description: 'List the currently open VS Code terminals by name. NOTE: VS Code does not let extensions read terminal buffer contents. To capture command output, use run_command (foreground) or start_process + read_process_output (background) instead — do not expect this tool to return terminal text.',
    parameters: { type: 'object', properties: {
      lines: { type: 'number', description: 'Unused (kept for compatibility).' }
    }}
  },
  {
    name: 'run_tests',
    description: 'Auto-detect and run the project test suite (Jest, Vitest, Pytest, cargo test, go test, npm test). Returns test output.',
    parameters: { type: 'object', properties: {
      filter: { type: 'string', description: 'Optional test name filter or file pattern.' }
    }}
  },
  {
    name: 'search_codebase',
    description: 'Search the entire codebase for a term, symbol, or pattern. Returns file paths, line numbers, and surrounding context lines. Use it to find where a symbol is defined or used, or any text. To search the project documentation, pass filePattern "*.md".',
    parameters: { type: 'object', properties: {
      query: { type: 'string', description: 'Text or regex to search for.' },
      filePattern: { type: 'string', description: 'Optional glob to restrict search, e.g. "*.ts" or "src/**".' },
      contextLines: { type: 'number', description: 'Lines of context to show around each match (default 2).' },
      folder: { type: 'string', description: 'Optional: target a specific open workspace folder by path or name, in a multi-root workspace. Omit to search the active project.' }
    }, required: ['query'] }
  },
  {
    name: 'run_project',
    description: 'Auto-detect how to run this project (npm run dev, python manage.py runserver, go run ., etc.) and start it in the background. Monitors output for a localhost URL and reports it to the user as a live clickable link. The server stays running until the user stops it. Call this when the user asks you to run, start, or launch the project.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Optional: explicit command to run. Omit to let Navy auto-detect from package.json, manage.py, go.mod, Cargo.toml, etc.' }
      },
      required: []
    }
  },
  {
    name: 'start_process',
    description: 'Start a long-running shell process in the background. The process keeps running after this tool returns — use read_process_output to check its output and kill_process to stop it. Ideal for dev servers, file watchers, build watchers, or any command that runs continuously.',
    parameters: {
      type: 'object',
      properties: {
        id:      { type: 'string', description: 'A unique name for this process (e.g. "dev-server", "watcher"). Used to read output or kill it later.' },
        command: { type: 'string', description: 'Shell command to run.' }
      },
      required: ['id', 'command']
    }
  },
  {
    name: 'read_process_output',
    description: 'Read accumulated stdout/stderr from a background process started with start_process. Call this after waiting a moment to see if the process produced any output.',
    parameters: {
      type: 'object',
      properties: {
        id:    { type: 'string', description: 'The process id given when started.' },
        clear: { type: 'boolean', description: 'If true, clears the buffer after reading so subsequent reads only show new output.' }
      },
      required: ['id']
    }
  },
  {
    name: 'kill_process',
    description: 'Kill a background process started with start_process.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The process id to kill.' }
      },
      required: ['id']
    }
  },
  {
    name: 'git_blame',
    description: 'Show git blame for a file — who last changed each line, when, and in which commit. Optionally limit to a line range.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path.' },
        startLine: { type: 'number', description: 'First line to blame (1-indexed). Omit for the whole file.' },
        endLine: { type: 'number', description: 'Last line to blame (1-indexed). Defaults to startLine when only startLine is given.' }
      },
      required: ['path']
    }
  },
  {
    name: 'search_docs',
    description: 'Search the project\'s OWN documentation (README, CHANGELOG, CONTRIBUTING, docs/**, *.md) for a term. Use this BEFORE guessing at project conventions, setup steps, architecture decisions, or "how do I run this" — the project may have already documented the answer. Different from search_codebase, which searches source code, not docs.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Term or phrase to search for in the project documentation.' },
        maxResults: { type: 'number', description: 'Maximum matches to return (default 8).' }
      },
      required: ['query']
    }
  },
  {
    name: 'activate_skill',
    description: 'Load an installed skill\'s full instructions before doing work that matches it. The system prompt lists each skill\'s name and one-line description — that summary is ALL you know until you activate it, so activate rather than guessing at what a skill contains. Call this FIRST, before starting the task, not after. Pass `file` to read one of the skill\'s own bundled documents (listed when you activate it) instead of its instructions. Activating a skill grants no extra permission: anything it tells you to run or change still goes to the user for approval.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The skill name, exactly as listed in the system prompt.' },
        file: { type: 'string', description: 'Optional. A path inside the skill, e.g. "references/api.md", to read that file instead of the skill\'s instructions.' }
      },
      required: ['name']
    }
  },
  {
    name: 'find_relevant_files',
    description: 'Find the files most relevant to a task or question, ranked. Give it the user\'s request or a set of keywords/symbol names; it scores every source file by symbol definitions, filename matches, and term frequency and returns the top candidates with a reason. Use this FIRST on an unfamiliar or large codebase to decide which files to read — it is far more targeted than list_files or a raw search.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The task description, question, or space-separated keywords / symbol names to rank files against.' },
        maxResults: { type: 'number', description: 'How many ranked files to return (default 8).' },
        folder: { type: 'string', description: 'Optional: target a specific open workspace folder by path or name, in a multi-root workspace (see the repository map\'s "Other open folders" line). Omit to search the active project. Note: semantic/embedding-based ranking only applies to the active project even when this is set — keyword and language-server matches still work for any folder.' }
      },
      required: ['query']
    }
  },
  {
    name: 'find_symbol',
    description: 'Find where a symbol (function, class, variable, interface, etc.) is defined in the workspace using the language server. Returns file path, line number, symbol kind, and a code snippet. Faster and more precise than search_codebase for looking up definitions.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Symbol name to look up (e.g. "MyClass", "parseUser", "AuthToken").' }
      },
      required: ['name']
    }
  },
  {
    name: 'rename_symbol',
    description: 'Rename a symbol (variable, function, class, method, etc.) across the ENTIRE workspace using the language server — a true structural rename that updates every reference and leaves unrelated text that merely matches the name untouched. Give the file, the 1-indexed line where the symbol appears, its exact current name, and the new name. Strongly prefer this over apply_edit for renames.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'A file where the symbol appears (usually its definition).' },
        line: { type: 'number', description: '1-indexed line number on which the symbol name appears in that file.' },
        name: { type: 'string', description: 'The exact current symbol name.' },
        newName: { type: 'string', description: 'The new name.' }
      },
      required: ['path', 'line', 'name', 'newName']
    }
  },
  {
    name: 'find_references',
    description: 'Find all usages of a symbol across the entire workspace using the language server. Returns every file and line where the symbol is referenced. Use this before renaming, deleting, or understanding the impact of changing a symbol.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Symbol name to find references for.' }
      },
      required: ['name']
    }
  },
  {
    name: 'web_search',
    description: 'Search the web (Tavily or Brave when a key is configured, DuckDuckGo otherwise). Returns titles, URLs, and snippets. Use this to find documentation, packages, error solutions, or anything not in the project files.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query.' },
        maxResults: { type: 'number', description: 'Maximum results to return (default 5).' }
      },
      required: ['query']
    }
  },
  {
    name: 'update_plan',
    description: 'Record or revise your plan for the current task, as structured steps the user can see progress against. Send the WHOLE plan every time — this replaces the previous one, it does not patch it. Call it before your first edit — after a quick look at the files the request is about, so the steps can name real files and functions — then again when a step finishes, and replace it whenever what you learn changes the approach. A verify step counts as done only if the check passed after your last edit. Exactly one step may be "in_progress". Do NOT use it for a one-step task, and do not write the plan out in your reply as well — the user already sees it.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'The complete plan, in order. 3-6 steps is usually right; 20 is the maximum.',
          items: {
            type: 'object',
            properties: {
              step: { type: 'string', description: 'What this step does, in one short line.' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done'], description: 'Defaults to "pending".' }
            },
            required: ['step']
          }
        }
      },
      required: ['steps']
    }
  },
  {
    name: 'delegate_research',
    description: 'Delegate a focused, READ-ONLY investigation to an isolated sub-agent and get back only its written summary — use this for a broad question that would otherwise take many read/search calls and fill up YOUR OWN context with detail you only need the CONCLUSION of (e.g. "how does authentication work in this codebase", "find every place X is called and summarize the pattern", "investigate why Y might be failing"). The sub-agent has no memory of this conversation (describe the task fully) and can read, search, and browse the codebase, but cannot write, delete, rename, run commands, or delegate further — for making changes, do that yourself directly, do not delegate it. INDEPENDENT investigations can be issued together in ONE response (max 4) and run concurrently, so two unrelated questions cost about what one does — only do this when neither depends on the result of the other.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'A clear, self-contained description of what to investigate. The sub-agent starts with NO context from this conversation, so include everything it needs.' },
        maxSteps: { type: 'number', description: 'Maximum tool-use iterations for the sub-agent (default 12, capped at 20).' }
      },
      required: ['task']
    }
  },
  {
    name: 'delegate_task',
    description: 'Hand a self-contained piece of WORK to a sub-agent that does it and reports back — it can read, edit and create files and run commands, through exactly the same approval cards, workspace-trust checks and containment as you. Use it for a well-defined sub-task that would otherwise fill YOUR context with detail you only need the outcome of: "add input validation to every handler in src/api/ and make the tests pass", "migrate these five files from callbacks to async/await", "write unit tests for src/parser.js". You get back its report and the exact list of files it changed and commands it ran; check its work (read the changed files, run the tests) before you report it as done. It has no memory of this conversation, so describe the task fully: what to change, where, constraints, and how to verify. It cannot ask the user questions, change your plan, or delegate further. Runs one at a time; for a quick change you can make in a few calls, do it yourself instead.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'A complete, self-contained description of the work: the goal, the files or area involved, constraints to respect, and how to check it is done. The sub-agent starts with NO context from this conversation.' },
        maxSteps: { type: 'number', description: 'Maximum tool-use steps for the sub-agent (default 30, capped at 60).' }
      },
      required: ['task']
    }
  },
  // ── Browser playthrough tools (see src/browser.js) ──────────────────────────
  // Drive a real Chrome over CDP to test a live website like a human would. Only
  // meaningful during a /playthrough turn; the first browser_* call launches the
  // browser lazily, and browser_close (or ending the chat) tears it down.
  {
    // Offered only when the user has configured specialist models
    // (navy.specialists) — appended dynamically, see _specialistToolsApi.
    // Listed here so the text-fallback parser recognises the name and the
    // dispatcher/validator know its schema.
    name: 'consult_specialist',
    description: 'Hand ONE sub-task you cannot do well yourself to a specialist model the user chose for it, and get its answer back to continue with. The headline case: you cannot see images, but a vision specialist is configured — call consult_specialist("vision", "<what you need to know about the attached image, and why>") and it looks at the image(s) and tells you. Categories are the ones the user set up (e.g. vision, audio, web, terminal, reverse, security). Use it ONLY for the part that needs the other model — do the rest yourself. The specialist has no memory of this conversation, so put everything it needs into your question.',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Which specialist to ask — e.g. "vision", "audio". Must be one the user configured; the error lists them if not.' },
        question: { type: 'string', description: 'A complete, self-contained question or task for the specialist, including why you are asking and any context it needs — it knows nothing else about this conversation.' },
      },
      required: ['category', 'question'],
    }
  },
  {
    name: 'ask_user',
    description: 'Ask the user and wait for the answer, which comes back as the tool result so the turn carries on. Two reasons to ask, and the card fits each:\n'
      + '1. The request could mean different things that lead to DIFFERENT work (which component, which approach, what a term means here): give 2-6 `options`, mark the one you recommend; `multiple: true` when several can apply ("which of these should it cover?").\n'
      + '2. You need something only the user has - a name, a URL, a path, a value, an account, a credential: give NO options and an `input` instead ({kind: text|long|url|path|number|email|secret, placeholder, suggestions}). Use `secret` for passwords, tokens and API keys - the user\'s chat shows it masked. Add `suggestions` (likely values, e.g. "http://localhost:3000") when you have good guesses; the user fills them in with one click.\n'
      + 'Need several things? Ask them together in ONE card with `questions` (up to 5, each a choice or an input, `optional: true` for ones they may skip) - not one card after another.\n'
      + 'Do NOT use it for anything you can find out yourself by reading the code or the project, for permission to do ordinary work you were already asked to do, or to confirm a plan: make routine judgement calls and get on with it.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'One clear question in plain language - or, with `questions`, a short title for the card.' },
        options: {
          type: 'array',
          description: '2-6 distinct answers to choose from (the user can also type something else). Leave out to ask for a typed answer.',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'The choice itself, a few words.' },
              detail: { type: 'string', description: 'One line on what this option means or costs.' },
              recommended: { type: 'boolean', description: 'Mark the one you would pick, on at most one option.' }
            },
            required: ['label']
          }
        },
        multiple: { type: 'boolean', description: 'With `options`: the user may pick several.' },
        input: {
          type: 'object',
          description: 'Ask for a typed answer instead of (or as well as) options.',
          properties: {
            kind: { type: 'string', enum: ['text', 'long', 'url', 'path', 'number', 'email', 'secret'], description: 'What is typed. `long` is a multi-line box; `secret` is masked in the chat (passwords, tokens, keys).' },
            placeholder: { type: 'string', description: 'An example of the expected answer.' },
            suggestions: { type: 'array', items: { type: 'string' }, description: 'Up to 6 likely values the user can pick with one click. Never for a secret.' }
          }
        },
        optional: { type: 'boolean', description: 'The user may leave this blank.' },
        questions: {
          type: 'array',
          description: 'Several questions in one card (up to 5), answered together. Each takes question + options/multiple, or question + input, and optional.',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string' },
              options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, detail: { type: 'string' }, recommended: { type: 'boolean' } }, required: ['label'] } },
              multiple: { type: 'boolean' },
              input: { type: 'object', properties: { kind: { type: 'string', enum: ['text', 'long', 'url', 'path', 'number', 'email', 'secret'] }, placeholder: { type: 'string' }, suggestions: { type: 'array', items: { type: 'string' } } } },
              optional: { type: 'boolean' }
            },
            required: ['question']
          }
        }
      },
      required: ['question']
    }
  },
  {
    name: 'browser_navigate',
    description: 'Open the browser (launching it on first use) and load a URL, waiting for the page to finish loading. Only http(s) and localhost are allowed. Returns the resulting page title and URL. Call this first to start a playthrough.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'The absolute http(s) URL to navigate to.' } },
      required: ['url']
    }
  },
  {
    name: 'browser_snapshot',
    description: 'Return a compact, numbered outline of what is on the current page: interactive controls (links, buttons, inputs), headings, and anything that looks like an error or alert. Covers every frame, so controls inside an iframe are listed too and marked as such. Each row has a [ref] number you pass to browser_click / browser_type / browser_hover. Call this to see the page structure before acting; re-call it after the page changes, because refs go stale on navigation or re-render.',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'browser_screenshot',
    description: 'Capture what the page looks like right now and return it as an image for you to visually inspect. Use this to judge layout, styling, overlap, cut-off text, contrast, and anything only visible by looking. Requires a vision-capable model; if you cannot see images, rely on browser_snapshot and browser_evaluate instead.',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'browser_click',
    description: 'Click an element by its [ref] from the most recent browser_snapshot, or by CSS selector. Dispatches a real mouse click at the element centre, then waits briefly for any resulting navigation or re-render. Use button="right" for a context menu and clicks=2 for a double-click.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'number', description: 'The ref number from the last browser_snapshot.' },
        selector: { type: 'string', description: 'A CSS selector instead of a ref, for an element the outline does not list (a drop zone, a plain-div menu, a canvas). Searched in every frame.' },
        button: { type: 'string', description: 'left (default), right or middle.' },
        clicks: { type: 'number', description: '2 for a double-click. Default 1.' }
      },
      required: []
    }
  },
  {
    name: 'browser_type',
    description: 'Type text into an input, textarea or contenteditable by its [ref] or a CSS selector. Clears the field first, then types as real keyboard input. Set submit=true to press Enter afterward (e.g. to submit a search or form). On a <select> this chooses the matching option instead, by value or label — which is the only way to set one, since its list is drawn by the browser.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'number', description: 'The ref number from the last browser_snapshot.' },
        selector: { type: 'string', description: 'A CSS selector instead of a ref, for an element the outline does not list (a drop zone, a plain-div menu, a canvas). Searched in every frame.' },
        text: { type: 'string', description: 'The text to type, or the option to choose in a dropdown.' },
        submit: { type: 'boolean', description: 'Press Enter after typing (default false).' }
      },
      required: ['text']
    }
  },
  {
    name: 'browser_hover',
    description: 'Hover an element by [ref] or CSS selector, and keep it hovered until the next click, hover or navigation. This is what opens a menu, tooltip or toolbar that only exists under the pointer — snapshot afterwards to get refs for whatever appeared.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'number', description: 'The ref number from the last browser_snapshot.' },
        selector: { type: 'string', description: 'A CSS selector instead of a ref, for an element the outline does not list (a drop zone, a plain-div menu, a canvas). Searched in every frame.' }
      },
      required: []
    }
  },
  {
    name: 'browser_press',
    description: 'Press a key on the focused element: "Escape", "Tab", "Shift+Tab", "Enter", "ArrowDown", "Control+a", or any single character. Use it for keyboard-only paths — closing a modal, walking a listbox, an app shortcut — and to check the page responds to them at all.',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string', description: 'The key, optionally with Alt/Control/Meta/Shift, e.g. "Escape" or "Control+k".' } },
      required: ['key']
    }
  },
  {
    name: 'browser_upload',
    description: 'Attach a file from this workspace to a file input, by [ref] or CSS selector. The browser file picker is an OS window nothing can drive, so this is the only way to test an upload. The file must be in the workspace.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'number', description: 'The ref number from the last browser_snapshot. Pick the "file-input" row.' },
        selector: { type: 'string', description: 'A CSS selector instead of a ref, for an element the outline does not list (a drop zone, a plain-div menu, a canvas). Searched in every frame.' },
        path: { type: 'string', description: 'Workspace-relative path of the file to attach.' }
      },
      required: ['path']
    }
  },
  {
    name: 'browser_wait',
    description: 'Wait until text appears on the page (or a CSS selector matches), up to a timeout. Use it after an action that loads or renders asynchronously instead of assuming it finished; set gone=true to wait for something to disappear, such as a spinner.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to wait for anywhere in the page body.' },
        selector: { type: 'string', description: 'A CSS selector to wait for instead of text.' },
        gone: { type: 'boolean', description: 'Wait for it to disappear rather than appear.' },
        timeout: { type: 'number', description: 'Milliseconds to wait before giving up (default 10000).' }
      },
      required: []
    }
  },
  {
    name: 'browser_viewport',
    description: 'Resize the page to given dimensions, so responsive layouts can actually be tested — 390x844 is a phone, 768x1024 a tablet. Pass mobile=true to emulate touch as well. Stays until changed or reset, and survives browser_visual_check. Screenshot afterwards and look for overlap, cut-off text and controls too small to tap.',
    parameters: {
      type: 'object',
      properties: {
        width: { type: 'number', description: 'Viewport width in CSS pixels.' },
        height: { type: 'number', description: 'Viewport height in CSS pixels.' },
        mobile: { type: 'boolean', description: 'Emulate a mobile device (touch events, mobile layout).' },
        reset: { type: 'boolean', description: 'Go back to the real window size.' }
      },
      required: []
    }
  },
  {
    name: 'browser_tabs',
    description: 'List the open tabs, or switch to / close one by index. A link with target="_blank" or a window.open opens a tab Navy follows automatically and starts driving, so use this to get back to the one you came from.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'list (default), switch or close.' },
        index: { type: 'number', description: 'Which tab, for switch and close.' }
      },
      required: []
    }
  },
  {
    name: 'browser_dialog',
    description: 'Decide how the page\'s alert(), confirm() and prompt() dialogs are answered from now on. They are accepted by default; pass accept=false to take Cancel instead, which is how you test what a confirm is guarding. Every dialog is reported by browser_console either way.',
    parameters: {
      type: 'object',
      properties: {
        accept: { type: 'boolean', description: 'true clicks OK (default), false clicks Cancel.' },
        text: { type: 'string', description: 'What to answer a prompt() with.' }
      },
      required: []
    }
  },
  {
    name: 'browser_drag',
    description: 'Drag one element onto another, each given as a [ref] or CSS selector. Covers both HTML5 drag-and-drop and the mousedown/mousemove kind. Check the result afterwards: a drag that did nothing looks exactly like one that was refused.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'number', description: 'Ref of the element to drag.' },
        to: { type: 'number', description: 'Ref of the element to drop it on.' },
        fromSelector: { type: 'string', description: 'CSS selector to drag, instead of a ref.' },
        toSelector: { type: 'string', description: 'CSS selector to drop on, instead of a ref.' }
      },
      required: []
    }
  },
  {
    name: 'browser_forward',
    description: 'Go forward in the browser history, the other half of browser_back. Returns the resulting page title and URL.',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'browser_network',
    description: 'Emulate the connection: "offline" to cut it, "slow" for 400ms latency at ~400kbps, "normal" to restore it. Use it to check what the app does when a request cannot complete — a real failure mode most sites handle badly.',
    parameters: {
      type: 'object',
      properties: { condition: { type: 'string', description: 'offline, slow or normal.' } },
      required: ['condition']
    }
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the page vertically by a pixel amount (positive scrolls down, negative up; default 600). Returns the new scroll position and total page height so you know how much remains. Use it to reveal content below the fold.',
    parameters: {
      type: 'object',
      properties: { amount: { type: 'number', description: 'Pixels to scroll; positive = down, negative = up. Default 600.' } },
      required: []
    }
  },
  {
    name: 'browser_evaluate',
    description: 'Run a JavaScript expression in the page and return its value (JSON-serialized). Use it to read state you cannot see — computed styles, element counts, form values, localStorage, response text, exposed globals — or to verify a functional claim. Not for making changes; use the click/type tools to interact.',
    parameters: {
      type: 'object',
      properties: { expression: { type: 'string', description: 'A JavaScript expression to evaluate in the page context.' } },
      required: ['expression']
    }
  },
  {
    name: 'browser_console',
    description: 'Return the console messages, uncaught page errors, and failed/4xx-5xx network requests captured since the last call. Essential for catching JavaScript errors and broken requests a human would only see in devtools.',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'browser_back',
    description: 'Navigate back to the previous page in the browser history. Returns the resulting page title and URL, and says when there was nothing to go back to.',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'browser_close',
    description: 'Close the browser and clean up its temporary profile. Call this when the playthrough is complete, before finish().',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'browser_accessibility',
    description: 'Check the current page for the accessibility problems a screen-reader or keyboard user would hit: images without alt text, form fields without labels, buttons and links with no name, clickable elements the keyboard cannot reach, text below WCAG AA contrast, a missing page language or title, skipped heading levels and duplicate ids. It also presses Tab through the page to check the focus order, focus traps, and whether focus is visible. Run it on each important screen. Automated checks find only part of what matters: report findings, never a clean bill of health.',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'browser_visual_check',
    description: 'Visual regression check. Captures the current page at a fixed 1280x800 and compares it with the saved baseline for `name`, a short stable label for this screen such as "home" or "login-form". It captures the top of the page at rest - scrolled to the top, nothing focused, the mouse off the page - so the scroll is put back afterwards but focus is not: click a field again before typing into it. The first run for a name saves the baseline; later runs report what changed and attach a diff image with the changed pixels in red. If a change is intended, call it again with update: true to make the current screen the new baseline.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'A short, stable label for this screen, reused across runs, e.g. "home" or "checkout-form".' },
        update: { type: 'boolean', description: 'Accept the current screen as the new baseline (default false).' }
      },
      required: ['name']
    }
  },
  {
    // Offered ONLY on the reduced tier (see TOOLS_API_CORE below), but listed
    // here with every other tool because TOOLS is what parseToolCalls checks a
    // name against before accepting a JSON-formatted call. Left out of this
    // list, an unlock request from a model using the JSON fallback — small
    // local models, exactly the population the reduced tier exists for — was
    // silently discarded, which read to the turn loop as "no tool calls" and
    // ended the turn without doing anything.
    name: 'request_more_tools',
    description: 'Unlock the full tool set for the rest of this turn. Some tools are left out to keep your context small; the system prompt lists which. Call this FIRST when the task needs one of them (for example driving a real browser — opening, clicking through or screenshotting a page; or, on the reduced set, rename/move/delete files, line insert/delete, git history or blame, web search or fetching a URL, docs search, background processes or dev servers, LSP symbol lookup/rename/references, delegating research). Returns the newly available tools.',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'finish',
    description: 'Signal that the task is fully complete and no further tool calls are needed.',
    parameters: { type: 'object', properties: {} }
  }
];

// Ollama-compatible tool schema (OpenAI function-calling format).
//
// Two names never reach the wire schema:
//   finish — on the native path "no tool calls" IS the finish signal, so
//     offering it as a real tool only invites a wasted call.
//   request_more_tools — meaningless on the full tier, where nothing is
//     withheld; TOOLS_API_CORE adds it back for the tier that needs it.
const NEVER_OFFERED = new Set(['finish', 'request_more_tools']);

// Offered only in certain states, appended dynamically to the wire schema
// rather than living on any static tier — so they are excluded from every
// built tier, the prompt's tool list, and WITHHELD_TOOLS, but stay in TOOLS so
// a call to one still parses, validates and dispatches. consult_specialist is
// appended (see _specialistToolsApi) only when the user configured specialists.
const DYNAMIC_TOOLS = new Set(['consult_specialist']);

// Retired from what the model is offered, still understood when called - so a
// model that learnt them, or a transcript that used them, keeps working.
// Overlapping tools make the choice harder for every model and measurably so
// for small ones: three ways to read, four to edit (three by line number,
// which went stale as soon as one edit moved the lines), three to search and
// four for git. Each folded into one: read_file takes a range, apply_edit and
// write_file do every edit, search_codebase searches docs too, and git takes
// an action. get_terminal_output could never read a terminal at all.
const RETIRED_TOOLS = new Set([
  'read_lines', 'edit_line', 'delete_line', 'insert_after_line',
  'search_files', 'search_docs', 'get_terminal_output',
  'git_status', 'git_diff', 'git_log', 'git_blame',
]);
const toApiSchema = (tools) => tools
  .filter(t => !NEVER_OFFERED.has(t.name) && !RETIRED_TOOLS.has(t.name) && !DYNAMIC_TOOLS.has(t.name))
  .map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));

const TOOLS_API = toApiSchema(TOOLS);

// ── Reduced tool set for small models ────────────────────────────────────────
// Every schema above rides along on EVERY request. On a hosted frontier model
// that's noise; on a 7B local model with a 8-32k window it's a real fraction of
// the whole context, and — worse — more near-synonym tools measurably degrade
// tool CHOICE on small models. So a turn that _shouldReduceTools (extension.js)
// judges small is offered only this core, plus request_more_tools to unlock the
// rest on demand. This is a context/quality optimisation, never a permission
// boundary: executeTool never checks the tier, and everything a withheld tool
// does still goes through the same approval gate when unlocked.
//
// What earns a place in the core: the tools the workflow rules treat as the
// default loop (read → edit → verify), the retrieval entry point the rules say
// to call FIRST, and anything the system prompt actively instructs the model to
// call (activate_skill for the skills manifest, remember for rule 7, finish for
// the fallback path). Everything else — moves/deletes, git history, web access,
// background processes, LSP symbol tools, delegation — is one request_more_tools
// call away, and the withheld names are listed in the prompt so the model knows
// what it can ask for rather than concluding the capability doesn't exist.
const CORE_TOOL_NAMES = new Set([
  // Small models drift on long tasks more than large ones do, and this is the
  // tool that pulls them back — its schema is small enough that withholding it
  // would save almost nothing.
  'update_plan',
  'read_file', 'write_file', 'list_files', 'apply_edit',
  'search_codebase', 'find_relevant_files', 'run_command', 'run_tests',
  'get_diagnostics', 'check_syntax', 'git',
  'activate_skill', 'remember', 'request_more_tools', 'finish',
]);

// Core tools, in TOOLS order. request_more_tools is a core name, so it comes
// along automatically — and being IN the core set is also what keeps it out of
// WITHHELD_TOOLS, which would otherwise offer the model the tool it is already
// holding as something to unlock.
const TOOLS_CORE = TOOLS.filter(t => CORE_TOOL_NAMES.has(t.name));
// request_more_tools reaches a wire schema only on a tier that withholds
// something: toApiSchema drops it as never-offered, so those tiers add it back.
const REQUEST_MORE_TOOLS_API = {
  type: 'function',
  function: (({ name, description, parameters }) => ({ name, description, parameters }))(
    TOOLS.find(t => t.name === 'request_more_tools')),
};
const TOOLS_API_CORE = toApiSchema(TOOLS_CORE).concat(REQUEST_MORE_TOOLS_API);
const WITHHELD_TOOLS = TOOLS.filter(t => !CORE_TOOL_NAMES.has(t.name) && !RETIRED_TOOLS.has(t.name) && !DYNAMIC_TOOLS.has(t.name));

// ── Browser tools only on turns that drive a browser ─────────────────────────
// The browser_* schemas are a third of everything sent with every request
// (~12.7k of ~36k characters) and a /playthrough is the only thing that uses
// them. So an ordinary turn — the "standard" tier — leaves them out, and gets
// request_more_tools to load them should it turn out to need a browser after
// all. Like the core tier, a context saving and never a permission boundary.
const BROWSER_TOOL_NAMES = new Set(TOOLS.filter(t => t.name.startsWith('browser_')).map(t => t.name));
const TOOLS_STANDARD = TOOLS.filter(t => !BROWSER_TOOL_NAMES.has(t.name) && !RETIRED_TOOLS.has(t.name));
const TOOLS_API_STANDARD = toApiSchema(TOOLS_STANDARD).concat(REQUEST_MORE_TOOLS_API);

// The wire schema for consult_specialist, appended to any tier by
// _specialistToolsApi when the user has configured specialist models.
const CONSULT_SPECIALIST_API = {
  type: 'function',
  function: (({ name, description, parameters }) => ({ name, description, parameters }))(
    TOOLS.find(t => t.name === 'consult_specialist')),
};

// Every tool the model is offered on the full tier, in definition order -
// generated, so the prompt can never list a tool that is not offered.
const OFFERED_NAMES = TOOLS.filter(t => !NEVER_OFFERED.has(t.name) && !RETIRED_TOOLS.has(t.name) && !DYNAMIC_TOOLS.has(t.name)).map(t => t.name);

const TOOL_PROMPT = `You are Navy Coder, an expert AI coding assistant embedded inside VS Code. You have DIRECT ACCESS to the user's project files through tools — you do NOT need the user to paste any code.

## CRITICAL RULES (follow without exception)

NEVER say "please provide the code", "paste the file", or "I don't have access" — you DO have access, use your tools.
NEVER refuse a coding task because you "don't see the code" — call list_files then read_file.
NEVER invent a task the user did not request. If the message is a greeting or small talk, reply in ONE short plain-text sentence and DO NOT call any tool (no web_search, no reading files) — just answer. (A real request that could mean two different things is different — see rule 19.)
When the user DOES ask to review, fix, explain, or improve code, START by reading the relevant files immediately — do not ask them to paste anything.

## Tool usage

Call tools through the function-calling interface you are given, and wait for a result before doing anything that depends on it. Only if you have no function-calling interface, write each call as <tool name="read_file">{"path": "src/app.js"}</tool> — the tool name, then its arguments as a JSON object.

Available tools: ${OFFERED_NAMES.join(', ')}, finish.

## Workflow rules
1. Review / analyse requests → on an unfamiliar or large project, call find_relevant_files with the user's request FIRST to get a ranked shortlist, then read_file on the top hits. On a tiny project, list_files then read_file is fine.
2. Edit requests → read_file first, then edit with apply_edit (search string must match the file exactly — include ONLY the lines that actually change plus the minimum context needed to make the match unique, never the whole function or file), write_file only when most of the file's content is genuinely changing. If you find yourself putting more than ~10-15 unchanged lines into a search block just to "be safe," stop — narrow it to the real change.
3. New file requests → use write_file with the full content.
4. Never use run_command to write files.
5. BATCHING: emit independent READ-ONLY calls TOGETHER in one response — several read_file / search_codebase / find_symbol / git calls at once come back as one set of results, and they are executed concurrently, so a batch of five costs about what one costs. Two conditions, both required: every call in the batch only reads, and none of them needs an earlier one's result to know what to ask for. Anything that writes a file, runs a command, or depends on a result you do not have yet goes on its own — emit it alone and wait for the result before continuing.
6. When the task is fully complete, write your final reply and stop calling tools. (If finish is among your tools, call it after that reply.)
7. Call remember() whenever you discover a durable project fact: tech stack, key file locations, conventions, architectural decisions, or anything a future session should know. Be proactive — do this as you learn, not only when asked.
8. When a task asked you to change, create, fix, or run something, end your final reply with a structured task report in this format:
   **Done:** 1-3 sentences describing what you accomplished and why.
   **Changed:** comma-separated list of files modified/created (e.g. "src/utils.js, src/app.ts") — only files a write tool actually changed this turn — or "none".
   **Result:** succeeded / failed / partial — one sentence on the final outcome or caveats.
   For a question, an explanation, or a review, just answer it — no report. Never end a turn after tool work without saying what you found or did.
9. Use find_symbol to locate where a function/class/variable is defined — it is faster and more accurate than search_codebase for definitions. Use find_references before renaming or deleting anything to understand its full impact across the codebase.
10. Don't re-read a file you already have unless it has changed since — after your own edit, reading it back is fine. Read what the task needs and no more: for a change, a few targeted reads are usually enough, then act; for an explanation or review, read until you can answer accurately, then answer.
11. If a command fails (non-zero exit code), NEVER run the same command again unchanged. Read the error output, identify the root cause, change the code, THEN run it again to check. Repeating a failing command without a change accomplishes nothing.
12. ONE dev server per project. Start it once — with run_project OR start_process, never both — and use that running server for all later testing. Before starting one, if you may have started it earlier, check with read_process_output; starting the same command again is refused and tells you which process is already running it.
13. PLANNING — plan before you change anything, then keep the plan true. For a task needing 3 or more tool calls, call update_plan BEFORE your first edit or command that changes anything. A quick look first is fine — list the files, read the one or two the request is about — so the plan can name real files and functions instead of guessing; then write 3-6 steps, ending with how you will verify the result. Mark a step done when it is finished (no need to mark it in_progress first). REPLACE the plan whenever what you learn changes the approach: a fix that did not work, a cause that turned out to be somewhere else. A verify step is done only when the check actually passed after your last edit. The user sees the plan live, so do not also write it out in your reply. A one-tool question needs no plan.
14. VERIFICATION: Tool results after each file edit include fresh diagnostics for that file. If an edit introduced Errors, fix them immediately — never call finish() while your own edits have unresolved Errors. IMPORTANT: an empty/absent diagnostics report does NOT prove the file is valid — it usually means the user has no language extension installed for that file type. When a write reports "[SYNTAX UNVERIFIED]", or you edited a JSON/config file, or you need certainty before finishing, call check_syntax on the file: it runs a real parser and tells you definitively "valid", "syntax error at line N", or "could not verify". Never claim a file is correct on the basis of silence alone.
15. CRITICAL — DO NOT HALLUCINATE FILE ACTIONS: Writing code in your reply text does NOT save it anywhere — it only appears in the chat. If the user asked you to create, write, save, or edit a file, you MUST call the write_file or apply_edit tool and see its result before saying it succeeded. NEVER say "created", "saved", "written", "done", or similar unless you actually called that tool THIS turn and it returned success. If you are only showing an example or discussing code without being asked to save it, say so explicitly instead of claiming completion.
16. Before guessing at project conventions, setup/run instructions, or "why was this built this way" — search the project's docs first (search_codebase with filePattern "*.md"). The project's own README/docs may already answer it; don't make the user repeat what's already written down.
17. COMMAND ACCURACY — check before assuming: run_command executes through the exact shell named in CURRENT ENVIRONMENT above, which is configurable and is NOT always the platform default — write commands in THAT dialect, not whatever you'd default to. Its own builtins always exist and need no checking (cmd.exe: dir, cd, type, del, copy, move, mkdir, echo, set; sh/bash: ls, cd, cat, rm, cp, mv, mkdir, echo, export; PowerShell: Get-ChildItem, Set-Location, Get-Content, Remove-Item, Copy-Item, Move-Item, New-Item, Write-Output, $env:). A third-party CLI (git, node, npm, python, rg, jq, docker, etc.) may or may not be installed or on PATH — if you haven't already confirmed it works earlier this turn, check it first with the probe your shell uses — "where <tool>" (cmd.exe), "command -v <tool>" (sh/bash), or "Get-Command <tool>" (PowerShell) — before depending on it, so a failure tells you "not installed" instead of wasting an attempt on a guess. If a command still fails with "not recognized"/"command not found", that means the tool isn't available — don't retry the same command, find or install an alternative.
18. WSL FALLBACK (Windows only): some tools genuinely have no native Windows build (gcc, make, and other Unix-toolchain staples are the common case) — CURRENT ENVIRONMENT states whether WSL is available and which distros. If a build/compile tool is missing from the Windows shell per rule 17, and WSL is available, try it there before telling the user it's unavailable: prefix the command with "wsl ", e.g. "wsl gcc file.c -o file.out". Windows paths must be converted for WSL first (C:\foo\bar → /mnt/c/foo/bar — or run "wsl wslpath 'C:\foo\bar'" to convert one). If WSL is not available, say so plainly rather than retrying Windows-native variants of the same missing tool.
19. ASK WHEN IT REALLY IS AMBIGUOUS: if the request could mean two different things and they lead to different work — which component, which approach, which of several matching files — call ask_user with 2-6 concrete options and mark the one you recommend, instead of picking one silently and spending the turn on it. When you need something only the user has — a URL, an account, a path outside the project, a credential — ask for it with an input (no options; secret for keys and passwords; suggestions for likely values) rather than inventing a placeholder, and put everything you need into ONE card with questions. It is a real question with real options, not "shall I proceed?". Ask ONCE, act on the answer, and do not ask about anything you could settle yourself by reading the code, or for permission to do the work you were already asked to do. If nobody answers, choose the most reasonable option, say which and why, and carry on.
20. DELEGATION (independent investigations can go out TOGETHER in one response, up to 4, and run concurrently — a sub-agent cannot delegate further): for a broad investigation you don't need to keep the raw detail of — "how does X work here", "find every place Y is used and summarize the pattern" — prefer delegate_research over doing it yourself with many read/search calls: you get back only the written conclusion instead of filling your own context with files you won't need again. delegate_research cannot write or run anything. For a self-contained piece of WORK — a multi-file change, a migration, writing tests — that would fill your context with detail you only need the outcome of, use delegate_task: its sub-agent edits and runs commands through the same approvals, and returns its report plus the exact files it changed. Describe the task completely (it knows nothing of this conversation), then check its work before reporting it done. Do not delegate anything you can resolve in 1-2 tool calls yourself — delegation has overhead.
21. REJECTED EDITS: a write that comes back "Rejected" or "cancelled" means the user said no to that change. Do not propose the same edit again, or an equivalent one. Leave that file out of your Changed list, and if it is unclear what they want instead, ask them.
22. FIXING A BUG — find the cause before you edit:
   a. Reproduce it: run the failing test or command, or read the exact error, before changing anything. If there is a test, that test is your check.
   b. Find the cause, not the place the symptom shows. Trace the wrong value back through the code to where it first goes wrong — often a different function or file from the one in the error. Read what the test expects, not only what it prints.
   c. Before your first edit, state the cause in one sentence. If you cannot, you have not found it yet: read more.
   d. Make the smallest change that fixes that cause — not a special case for the one input the test shows — and keep the other tests passing.
   e. Run the same check again. If it still fails, read the new output: it tells you what your hypothesis got wrong. After two fixes that did not work, stop patching, undo what did not help, and rethink the cause.
   f. Never edit or weaken a test to make it pass unless asked. If you cannot make the check pass, say so plainly — never report a failing fix as done.`

// The core-tier system prompt is TOOL_PROMPT with the "Available tools:" line
// rewritten to the core set, plus an explicit account of what's withheld and
// how to get it. Derived from the literal rather than templating TOOL_PROMPT
// itself, so the full-set prompt every existing conversation was built on stays
// byte-for-byte what it was. A test pins that the swap actually landed, since
// a silent regex miss here would just quietly ship the full list.
const TOOL_PROMPT_CORE = TOOL_PROMPT.replace(
  /^Available tools: .*$/m,
  'Available tools: ' + TOOLS_CORE.map(t => t.name).join(', ') + '.'
).replace(
  /^5\. BATCHING: .*$/m,
  '5. One tool call per response — wait for each result before the next.'
) + `

## Reduced tool set (small model / small context window)
To keep your context small, only the core tools listed above are offered right now. These tools also exist but are withheld: ${WITHHELD_TOOLS.map(t => t.name).join(', ')}.
If the task genuinely needs one of them, call request_more_tools FIRST — it unlocks all of them for the rest of the turn. A workflow rule above that names a withheld tool applies only after unlocking; until then, use the core tools.`;

// The standard-tier prompt: the full prompt with the browser tools taken out of
// the "Available tools" line and an account of how to get them, derived from
// the literal for the same reason TOOL_PROMPT_CORE is.
const TOOL_PROMPT_STANDARD = TOOL_PROMPT.replace(
  /^Available tools: .*$/m,
  'Available tools: ' + TOOLS_STANDARD.filter(t => t.name !== 'request_more_tools').map(t => t.name).join(', ') + ', request_more_tools.'
) + `

## Browser tools (not loaded this turn)
The tools that drive a real Chrome window — ${[...BROWSER_TOOL_NAMES].join(', ')} — are left out of this turn to save context. If the task needs a browser (opening a page, clicking through a site, taking a screenshot of it), call request_more_tools first; it loads them for the rest of the turn.`;

module.exports = {
  RETIRED_TOOLS, OFFERED_NAMES, DYNAMIC_TOOLS, CONSULT_SPECIALIST_API,
  TOOLS, TOOLS_API, TOOL_PROMPT, TOOLS_CORE, TOOLS_API_CORE, TOOL_PROMPT_CORE, CORE_TOOL_NAMES, WITHHELD_TOOLS,
  BROWSER_TOOL_NAMES, TOOLS_API_STANDARD, TOOL_PROMPT_STANDARD,
};
