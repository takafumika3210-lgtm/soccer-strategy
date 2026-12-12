@echo off
pushd "%~dp0"
chcp 65001 >nul
title Soccer Tactical AI - Local Preview

echo ========================================================
echo   Soccer Tactical AI (スマホ内完結型 Webアプリ プレビュー)
echo ========================================================
echo.
echo ローカル確認用サーバーを起動しています: http://localhost:8000
echo （終了するにはこのウィンドウで Ctrl+C を押すか閉じてください）
echo.

start "" "http://localhost:8000"

if exist "C:\Users\takaf\AppData\Local\Programs\Python\Python312\python.exe" (
    "C:\Users\takaf\AppData\Local\Programs\Python\Python312\python.exe" -m http.server 8000
) else (
    npx --yes serve -l 8000 .
)

popd
pause
