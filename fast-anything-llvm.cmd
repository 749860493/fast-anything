@echo off
setlocal
set "FA_LLVM=%~dp0target\toolchains\llvm-mingw-20261202-ucrt-x86_64\bin"
if not exist "%FA_LLVM%\clang++.exe" (
  echo Local LLVM-MinGW is missing. Use fast-anything.cmd with an installed C++ compiler. 1>&2
  exit /b 1
)
set "PATH=%FA_LLVM%;%PATH%"
node "%~dp0dist\cli.js" %*
exit /b %errorlevel%
