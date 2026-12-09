@echo off
setlocal
cd /d "%~dp0"
if not exist build mkdir build

if exist "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" (
    call "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul
) else if exist "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat" (
    call "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul
) else (
    echo ERROR: Visual Studio Build Tools not found.
    exit /b 1
)

cl /O2 /arch:AVX2 /std:c++17 /EHsc /DNDEBUG agnt_reflex.cpp /Fe:build\agnt-reflex.exe /Fo:build\agnt_reflex.obj
if errorlevel 1 exit /b 1
echo BUILD OK: build\agnt-reflex.exe
