# A stand-in for the CUDA component, for runners without an NVIDIA card: ggml-cuda.dll that imports cudart64_12.dll,
# laid out as gpu-cuda-windows-x64 is. Loading it leaves a marker that names the program and the backend folder, so
# the Windows end to end proves whisper.cpp and llama.cpp find the component and its libraries (CI only, never shipped).
cmake_minimum_required(VERSION 3.20)
project(sauri_cuda_standin C)
add_library(cudart64_12 SHARED cudart.c)
add_library(ggml-cuda SHARED ggml_cuda.c)
target_link_libraries(ggml-cuda PRIVATE cudart64_12)
