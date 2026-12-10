@echo off
REM Build the ShareAnw Windows input helper.
REM Produces: native\win\build\shareanw-input.exe
REM
REM Easiest: open "x64 Native Tools Command Prompt for VS" (installed with
REM Visual Studio Build Tools), cd into this folder, and run:  build.bat
REM It also works from a normal prompt if either cl.exe or g++ is on PATH.

setlocal
cd /d "%~dp0"
if not exist build mkdir build

where cl >nul 2>nul
if %ERRORLEVEL%==0 (
  echo [build] using MSVC cl.exe
  cl /nologo /O2 /EHsc /std:c++17 /DUNICODE /D_UNICODE shareanw-input.cpp /Fe:build\shareanw-input.exe /Fo:build\ user32.lib shell32.lib ole32.lib
  if exist build\shareanw-input.exe ( del /q build\*.obj 2>nul & echo [build] OK -^> build\shareanw-input.exe & exit /b 0 )
  echo [build] cl failed & exit /b 1
)

where g++ >nul 2>nul
if %ERRORLEVEL%==0 (
  echo [build] using MinGW g++
  g++ -O2 -std=c++17 shareanw-input.cpp -o build\shareanw-input.exe -luser32 -lgdi32 -lshell32 -lole32 -static -static-libgcc -static-libstdc++
  if exist build\shareanw-input.exe ( echo [build] OK -^> build\shareanw-input.exe & exit /b 0 )
  echo [build] g++ failed & exit /b 1
)

echo [build] ERROR: neither cl.exe nor g++ found on PATH.
echo         Open the "x64 Native Tools Command Prompt for VS" and run build.bat again,
echo         or install MinGW-w64 and add its bin folder to PATH.
exit /b 1
