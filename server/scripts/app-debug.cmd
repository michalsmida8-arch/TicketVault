@echo off
rem Agent helper: start the TicketVault app from source with the CDP port 9233 (panels keep their persist: logins).
rem Close it afterwards: the agent stops only the electron.exe whose command line has --remote-debugging-port=9233.
cd /d "%~dp0..\.."
start "" /min "node_modules\electron\dist\electron.exe" . --remote-debugging-port=9233 --remote-debugging-address=127.0.0.1
