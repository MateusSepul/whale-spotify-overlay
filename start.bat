@echo off
chcp 65001 >nul
title Whale - Spotify OBS Overlay (modo local)
cd /d "%~dp0"

echo =======================================================
echo          INICIANDO SPOTIFY OBS OVERLAY (MODO LOCAL)
echo =======================================================

rem --- 1. Node.js -------------------------------------------------------
where node >nul 2>nul
if errorlevel 1 if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [!] Node.js nao encontrado neste computador.
  where winget >nul 2>nul
  if errorlevel 1 (
    echo Baixe e instale o Node.js LTS em https://nodejs.org e abra este arquivo de novo.
    start "" https://nodejs.org/
    pause
    exit /b 1
  )
  echo Instalando Node.js LTS automaticamente pelo winget...
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
)

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [!] Node.js foi instalado, mas esta janela ainda nao o enxerga.
  echo     Feche esta janela e abra o start.bat novamente.
  pause
  exit /b 1
)

rem --- 2. Dependencias ---------------------------------------------------
set "NEED_INSTALL="
for %%D in (express ws multer dotenv) do (
  if not exist "node_modules\%%D\package.json" set "NEED_INSTALL=1"
)
if defined NEED_INSTALL (
  echo Instalando dependencias necessarias...
  call npm install --no-audit --no-fund --loglevel=error
  if errorlevel 1 (
    echo [!] Falha ao instalar dependencias. Verifique sua internet e tente de novo.
    pause
    exit /b 1
  )
)

rem --- 3. Servidor (reinicia sozinho se cair) -------------------------------
set "OPEN_BROWSER=1"
:loop
node server.js
if "%errorlevel%"=="2" goto fim
echo.
echo O servidor parou. Reiniciando em 3 segundos... (feche a janela para encerrar)
set "OPEN_BROWSER=0"
timeout /t 3 /nobreak >nul
goto loop

:fim
pause
