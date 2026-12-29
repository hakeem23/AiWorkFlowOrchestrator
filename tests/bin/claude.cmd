@echo off
rem Test stand-in for Claude Code: starts the real program, but with a fake key, a fake server and an empty setup.
rem What the app sets by itself for another provider stays, so that the tests can check it.
if not defined ANTHROPIC_BASE_URL set "ANTHROPIC_BASE_URL=%AIWF_FAKE_URL%"
if not defined ANTHROPIC_AUTH_TOKEN if not defined ANTHROPIC_API_KEY set "ANTHROPIC_API_KEY=%AIWF_FAKE_KEY%"
if not defined CLAUDE_CONFIG_DIR set "CLAUDE_CONFIG_DIR=%AIWF_FAKE_CONFIG%"
set "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"
"%AIWF_REAL_CLAUDE%" %*
