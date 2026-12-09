// Stands in for the CUDA runtime: writes loaded-by-<program>.txt next to itself, naming the backend folder that
// called it and whether ggml had loaded Vulkan first (CUDA must come first for it to be chosen).
#include <stdio.h>
#include <wchar.h>
#include <windows.h>

__declspec(dllexport) void sauri_standin_mark(const wchar_t *backend_dir, int vulkan_first) {
  wchar_t self[MAX_PATH], program[MAX_PATH], marker[MAX_PATH];
  HMODULE module = NULL;
  GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                     (LPCWSTR)&sauri_standin_mark, &module);
  GetModuleFileNameW(module, self, MAX_PATH);
  wchar_t *slash = wcsrchr(self, L'\\');
  if (slash) *slash = 0;
  GetModuleFileNameW(NULL, program, MAX_PATH);
  const wchar_t *name = wcsrchr(program, L'\\');
  name = name ? name + 1 : program;
  swprintf(marker, MAX_PATH, L"%ls\\loaded-by-%ls.txt", self, name);
  FILE *out = _wfopen(marker, L"w");
  if (!out) return;
  fwprintf(out, L"backend=%ls\nvulkan_first=%d\n", backend_dir, vulkan_first);
  fclose(out);
}
