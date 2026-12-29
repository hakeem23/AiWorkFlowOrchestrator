@echo off
rem Test stand-in for Grok Build: starts the real program, but every address leads to the fake server or nowhere.
node "%~dp0fake-grok.mjs" %*
