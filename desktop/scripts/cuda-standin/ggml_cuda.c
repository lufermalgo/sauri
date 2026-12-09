// Stands in for ggml-cuda.dll: ggml calls ggml_backend_init after loading it; returning NULL registers no device,
// so the program goes on with Vulkan or the CPU.
#include <wchar.h>
#include <windows.h>

__declspec(dllimport) void sauri_standin_mark(const wchar_t *backend_dir, int vulkan_first);

__declspec(dllexport) void *ggml_backend_init(void) {
  wchar_t self[MAX_PATH];
  HMODULE module = NULL;
  GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                     (LPCWSTR)&ggml_backend_init, &module);
  GetModuleFileNameW(module, self, MAX_PATH);
  wchar_t *slash = wcsrchr(self, L'\\');
  if (slash) *slash = 0;
  const wchar_t *folder = wcsrchr(self, L'\\');
  sauri_standin_mark(folder ? folder + 1 : self, GetModuleHandleW(L"ggml-vulkan.dll") != NULL);
  return NULL;
}
