@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 goto missing_node
if not exist "node_modules\.bin\tsx.cmd" goto missing_dependencies
echo Tongzhou Windows device setup - no automatic installation or retry.
echo 1. Check private storage
echo 2. Pair this device
echo 3. Register an existing Agent
echo 4. Check Codex protocol (no task prompt)
echo 5. Fixed Codex acceptance (REAL calls, confirm each sample)
echo 6. Authorize accepted Codex document execution
echo 7. Execute web-confirmed document tasks
echo 8. Keep the device online (no tasks)
echo 9. View or revoke local approvals
echo A. Reconcile an unknown document task
echo B. Reconcile an incomplete acceptance
echo C. 本机工作副本 - choose local folders and explicitly confirm selected text upload
echo Execution requires exact Windows evidence. Mac evidence is not reused.
choice /C 123456789ABC /N /M "Choose 1-9, A, B or C: "
if errorlevel 13 goto done
if errorlevel 12 goto workspace_choose
if errorlevel 0 if not errorlevel 1 goto done
if errorlevel 11 goto acceptance_reconcile
if errorlevel 10 goto reconcile
if errorlevel 9 goto approvals
if errorlevel 8 goto online
if errorlevel 7 goto execute
if errorlevel 6 goto authorize
if errorlevel 5 goto acceptance
if errorlevel 4 goto check
if errorlevel 3 goto register
if errorlevel 2 goto pair
call npm.cmd run device -- doctor
goto done
:workspace_choose
call npm.cmd run device -- workspace choose
goto done
:check
call npm.cmd run device -- check
goto done
:acceptance
call npm.cmd run device -- acceptance
goto done
:authorize
call npm.cmd run device -- authorize
goto done
:execute
call npm.cmd run device -- execute
goto done
:approvals
call npm.cmd run device -- approvals
goto done
:reconcile
call npm.cmd run device -- reconcile
goto done
:acceptance_reconcile
call npm.cmd run device -- acceptance-reconcile
goto done
:online
call npm.cmd run device -- run
goto done
:register
call npm.cmd run device -- register
goto done
:pair
call npm.cmd run device -- pair
goto done
:missing_node
echo Install Node.js 22.13 or newer from https://nodejs.org/ yourself.
goto done
:missing_dependencies
echo Dependencies are missing. Run npm.cmd ci in this folder yourself first.
echo This launcher does not install software or request administrator rights.
:done
echo No automatic retry. This window remains open for diagnostics.
pause
endlocal
