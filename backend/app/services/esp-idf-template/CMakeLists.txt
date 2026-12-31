cmake_minimum_required(VERSION 3.22)

# Arduino as ESP-IDF component (optional — only if ARDUINO_ESP32_PATH is set)
if(DEFINED ENV{ARDUINO_ESP32_PATH})
    set(EXTRA_COMPONENT_DIRS $ENV{ARDUINO_ESP32_PATH})
    # TinyUSB as Espressif's library builder packs it for the core, for a chip
    # whose boards can have Serial on the USB OTG port (set by espidf_compiler).
    if(DEFINED ENV{ARDUINO_TINYUSB_PATH})
        list(APPEND EXTRA_COMPONENT_DIRS $ENV{ARDUINO_TINYUSB_PATH})
    endif()
endif()

# User libraries — each subdirectory is a proper IDF component generated at build time
if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/user_libs")
    list(APPEND EXTRA_COMPONENT_DIRS "${CMAKE_CURRENT_SOURCE_DIR}/user_libs")
endif()

# Board identity defines written per-build by espidf_compiler (ARDUINO_<BOARD>,
# ARDUINO_USB_CDC_ON_BOOT/ARDUINO_USB_MODE when boards.txt declares CDC). Must
# run BEFORE project() so the definitions propagate to every component -- what
# `Serial` IS gets decided inside the arduino core's own sources.
include(${CMAKE_CURRENT_SOURCE_DIR}/velxio_board.cmake OPTIONAL)

include($ENV{IDF_PATH}/tools/cmake/project.cmake)

if(DEFINED ENV{ARDUINO_ESP32_PATH})
    # ESP-IDF 6 compiles C++ as C++26. The Arduino core adds -std=gnu++2a after
    # it and the last flag wins (platform.txt, the cpp_flags of its package), so
    # a sketch and its libraries are C++20 in the Arduino IDE, and here.
    # ESP-IDF projects keep ESP-IDF's standard.
    idf_build_set_property(CXX_COMPILE_OPTIONS "-std=gnu++2a" APPEND)
    # In the Arduino IDE a warning never stops a build, except a missing return
    # value (platform.txt, compiler.common_werror_flags). ESP-IDF turns all of
    # -Wall into errors, and each new compiler puts more warnings into -Wall.
    idf_build_replace_option_from_property(COMPILE_OPTIONS "-Werror" "-Werror=return-type")
endif()
project(velxio-sketch)
