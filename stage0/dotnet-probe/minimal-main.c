#include <emscripten/emscripten.h>

EMSCRIPTEN_KEEPALIVE int godotcsx_stage0_probe(void) {
    return 0;
}

int main(void) {
    return godotcsx_stage0_probe();
}
