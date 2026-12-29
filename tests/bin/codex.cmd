@echo off
rem Test stand-in for Codex: starts the real program, but every address leads to the fake server or nowhere.
set "CODEX_APP_SERVER_LOGIN_ISSUER=%AIWF_FAKE_URL%"
set "CODEX_REFRESH_TOKEN_URL_OVERRIDE=%AIWF_FAKE_URL%/oauth/token"
set "HTTPS_PROXY=http://127.0.0.1:9"
set "HTTP_PROXY=http://127.0.0.1:9"
set "NO_PROXY=127.0.0.1,localhost"
rem The app wants a sign-in to be kept encrypted. Here it goes into a plain file, to leave the Credential Manager of Windows alone.
set "STORE="
findstr /c:"store = \"auto\"" "%CODEX_HOME%\config.toml" >nul 2>nul && set "STORE=-c cli_auth_credentials_store=file"
"%AIWF_REAL_CODEX%" %* -c openai_base_url=%AIWF_FAKE_URL%/openai -c chatgpt_base_url=%AIWF_FAKE_URL%/chatgpt %STORE%
