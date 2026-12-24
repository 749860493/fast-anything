@echo off
setlocal DisableDelayedExpansion
set "parcel="
set /p "parcel="
if not defined parcel (
    echo UNKNOWN
    exit /b 0
)
setlocal EnableDelayedExpansion
echo(!parcel:~0,2!
exit /b 0
