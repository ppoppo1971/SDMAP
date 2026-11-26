@echo off
chcp 65001 > nul
title 도로대장 시설물 조사옵션 엑셀 변환기 (V02)
cd /d "%~dp0"

echo ================================================================
echo   [도로대장 시설물 조사옵션] 엑셀 -^> 프로그램 설정 자동 변환기
echo ================================================================
echo.

set "PY_CMD="
where python >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    python -c "import sys" >nul 2>nul
    if !ERRORLEVEL! EQU 0 set "PY_CMD=python"
)

if "%PY_CMD%"=="" (
    where py >nul 2>nul
    if %ERRORLEVEL% EQU 0 (
        py -3 -c "import sys" >nul 2>nul
        if %ERRORLEVEL% EQU 0 set "PY_CMD=py -3"
    )
)

if "%PY_CMD%"=="" (
    python --version >nul 2>nul
    if %ERRORLEVEL% EQU 0 (
        set "PY_CMD=python"
    ) else (
        py -3 --version >nul 2>nul
        if %ERRORLEVEL% EQU 0 set "PY_CMD=py -3"
    )
)

if "%PY_CMD%"=="" (
    echo [오류] 이 컴퓨터에서 파이썬^(Python^) 프로그램을 찾지 못했습니다.
    echo        파이썬을 설치하시거나, 스마트폰/PC 편집기 화면 안의
    echo        [조사항목 엑셀 불러오기] 버튼을 이용하면 파이썬 없이도 바로 적용됩니다!
    echo.
    pause
    exit /b 1
)

%PY_CMD% -c "import openpyxl" >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
    echo [안내] 엑셀 읽기 도구^(openpyxl^)가 설치되어 있지 않아 자동 설치를 시도합니다...
    %PY_CMD% -m pip install openpyxl
    echo.
)

if "%~1"=="" (
    echo [안내] 엑셀 파일 선택 창이 열립니다. 변환할 엑셀 파일을 선택해 주세요.
    echo        ^(창에서 [취소]를 누르면 기존 설정이 안전하게 유지됩니다^)
    echo.
    %PY_CMD% convert_excel_to_config.py
) else (
    echo [안내] 선택/드래그된 엑셀 파일로 변환을 진행합니다:
    echo        "%~nx1"
    echo.
    %PY_CMD% convert_excel_to_config.py "%~1"
)

set "EXIT_CODE=%ERRORLEVEL%"
echo.
echo ================================================================
if "%EXIT_CODE%"=="0" (
    echo   변환이 정상적으로 완료되었습니다!
    echo   열려 있는 크롬/엣지 화면에서 [Ctrl + F5]를 눌러 새로고침하세요.
) else if "%EXIT_CODE%"=="2" (
    echo   작업이 취소되었습니다. 기존 설정 파일은 변경되지 않았습니다.
) else (
    echo   변환 중 오류가 발생했습니다. 위의 안내 문구를 확인해 주세요.
)
echo ================================================================
pause > nul
