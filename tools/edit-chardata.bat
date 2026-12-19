@echo off
chcp 65001 >nul
cd /d "%~dp0\.."
title 角色数据编辑器 - 关闭此窗口即停止服务

echo.
echo   Dragon Ball Film - 角色数据可视化编辑器
echo   -----------------------------------------
echo.

where node >nul 2>nul
if errorlevel 1 goto nonode

echo   正在启动本地服务，稍后会自动打开浏览器...
echo   若浏览器没自动打开，请手动访问 http://127.0.0.1:8765
echo   用完回到这个窗口按 Ctrl+C 或关闭窗口即可停止。
echo.

node tools\chardata-editor.mjs
goto done

:nonode
echo   [错误] 没有找到 Node.js，请先安装 Node 18 或更高版本。
echo.
pause

:done
echo.
echo   服务已停止。
pause
