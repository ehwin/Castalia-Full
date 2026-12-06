@echo off
rem Castalia memory guard entry (called by Scheduled Task; runs and exits)
rem NOTE: keep this file ASCII-only -- cmd reads .cmd in the OEM codepage,
rem so non-ASCII comments get mangled and their tail is executed as commands.
rem The scheduled task itself now calls the exe directly; this file is a manual fallback.
set PYTHONPATH=
"%~dp0..\..\Castalia\Castalia.exe" "%~dp0castalia_guard.py"
