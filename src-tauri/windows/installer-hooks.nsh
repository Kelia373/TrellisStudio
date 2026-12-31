; Troupe shipped as "Termul Manager" up to 0.4.60, and the TrellisStudio preview
; no longer carries the Termul Manager removal hooks: PREINSTALL and POSTINSTALL
; were removed with the legacy installer migration. Only PREUNINSTALL stays.
;
; PREUNINSTALL protects the shared agent homes (issue #2156). Account
; directories under the identifier folder link shared entries back to
; ~/.claude, ~/.codex and ~/.gemini; on Windows a shared directory is a
; junction. The template deletes app data with `RmDir /r`, which walks into a
; junction and deletes the target's contents. So before that, every directory
; junction or symlink in app data is unlinked, without following it. Troupe
; recreates the account links on startup (ensure_links).
;
; The legacy product name and default binary below are still read by
; `src-tauri/src/legacy_uninstall.rs` to recognise a leftover pre-rename
; install at startup.

!include LogicLib.nsh

!define TROUPE_LEGACY_PRODUCTNAME "Termul Manager"
!define TROUPE_LEGACY_UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${TROUPE_LEGACY_PRODUCTNAME}"
!define TROUPE_LEGACY_DEFAULT_BINARY "termul-manager.exe"

; Set to 1 when a directory link in app data could not be removed.
Var TroupeLinkLeft

; Unlinks every directory junction or symlink below the directory on the stack.
; Never enters a reparse point: GetFileAttributesW identifies the link itself,
; and RemoveDirectoryW unlinks only that reparse point without touching target
; contents. Do not use RMDir /r: NSIS recurses through junctions and deletes
; the target's contents.
Function un.TroupeUnlinkDirLinks
  Exch $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5

  FindFirst $R1 $R2 "$R0\*"
  ${DoWhile} $R2 != ""
    ${If} $R2 != "."
    ${AndIf} $R2 != ".."
      StrCpy $R3 "$R0\$R2"
      ; Query the entry itself instead of probing "$R3\*.*": that wildcard is
      ; false for a junction whose target directory is empty, which would skip
      ; the link and leave it for RmDir /r to follow.
      System::Call 'kernel32::GetFileAttributesW(w R3) i .R4'
      ${If} $R4 <> -1
        IntOp $R5 $R4 & 0x10 ; FILE_ATTRIBUTE_DIRECTORY
        ${If} $R5 <> 0
          IntOp $R5 $R4 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
          ${If} $R5 <> 0
            DetailPrint "Unlinking $R3"
            System::Call 'kernel32::RemoveDirectoryW(w R3) i .R4'
            ; Verify the link is gone instead of trusting the return value.
            System::Call 'kernel32::GetFileAttributesW(w R3) i .R4'
            ${If} $R4 <> -1
              StrCpy $TroupeLinkLeft 1
            ${EndIf}
          ${Else}
            Push $R3
            Call un.TroupeUnlinkDirLinks
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
    FindNext $R1 $R2
  ${Loop}
  FindClose $R1

  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; Unlinks the directory links in an app data root (on the stack). A root that
; is itself a link is unlinked and never entered, so RmDir /r has nothing to
; follow there. Missing roots are ignored.
Function un.TroupeUnlinkAppData
  Exch $R0
  Push $R1
  Push $R2

  System::Call 'kernel32::GetFileAttributesW(w R0) i .R1'
  ${If} $R1 <> -1
    IntOp $R2 $R1 & 0x10 ; FILE_ATTRIBUTE_DIRECTORY
    ${If} $R2 <> 0
      IntOp $R2 $R1 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
      ${If} $R2 <> 0
        DetailPrint "Unlinking $R0"
        System::Call 'kernel32::RemoveDirectoryW(w R0) i .R1'
        System::Call 'kernel32::GetFileAttributesW(w R0) i .R1'
        ${If} $R1 <> -1
          StrCpy $TroupeLinkLeft 1
        ${EndIf}
      ${Else}
        Push $R0
        Call un.TroupeUnlinkDirLinks
      ${EndIf}
    ${EndIf}
  ${EndIf}

  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

!macro NSIS_HOOK_PREUNINSTALL
  ; Same condition as the template's app data deletion: an unticked box, an
  ; update, or a silent run leave app data and its links alone.
  ; Update safety (#215): Tauri runs the old uninstaller with $UpdateMode = 1
  ; during an in-app upgrade. This hook does nothing in update mode, and the
  ; template skips app-data deletion too, so upgrades overwrite only the
  ; install folder and never touch user data or ~/.claude/~/.codex/~/.gemini
  ; junctions. Portable builds never run this installer at all (the renderer
  ; switches them to the zip download flow).
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; The template checks for a running Troupe only after this hook. Check
    ; first: a running Troupe can recreate the links (ensure_links) after the
    ; sweep, and cancelling the close prompt must abort before any link is
    ; removed. The template's own check then finds nothing running.
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

    StrCpy $TroupeLinkLeft 0
    Push "$APPDATA\${BUNDLEID}"
    Call un.TroupeUnlinkAppData
    Push "$LOCALAPPDATA\${BUNDLEID}"
    Call un.TroupeUnlinkAppData
    ; A link that is still there would be followed by RmDir /r. Keeping all
    ; app data is safer than deleting through it. This only clears the app-data
    ; block: the template still deletes the app, shortcuts and uninstall key.
    ${If} $TroupeLinkLeft = 1
      DetailPrint "A linked folder in the app data could not be unlinked; app data is kept"
      StrCpy $DeleteAppDataCheckboxState 0
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; The NSIS uninstaller copies itself to %TEMP% before running. When %TEMP%
  ; is a Low-integrity directory (for example a sandboxed temp folder), that
  ; copy runs at Low integrity and every file/registry delete fails. Keep the
  ; real NSIS uninstaller under a helper name and install the launcher as
  ; uninstall.exe; the launcher starts the helper with a normal-integrity
  ; temp directory (see src-tauri/src/windows_uninstall_launcher.rs).
  ${If} ${FileExists} "$INSTDIR\uninstall-launcher.exe"
    ClearErrors
    Delete "$INSTDIR\uninstall-helper.exe"
    Rename "$INSTDIR\uninstall.exe" "$INSTDIR\uninstall-helper.exe"
    Rename "$INSTDIR\uninstall-launcher.exe" "$INSTDIR\uninstall.exe"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Done last so the template's earlier RMDir "$INSTDIR" can finish after the
  ; helper executable is removed.
  Delete "$INSTDIR\uninstall-helper.exe"
  Delete "$INSTDIR\uninstall-launcher.exe"
  RMDir "$INSTDIR"
!macroend
