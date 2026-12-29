#pragma once

#include "core/extension/gdextension_interface.gen.h"
#include "core/io/resource.h"
#include "godotcsx_api_bindings.h"
#include "scene/2d/node_2d.h"
#include "scene/main/node.h"
#include "scene/main/timer.h"

struct GodotCSXNativeApi {
    GDExtensionInterfaceObjectMethodBindPtrcall object_method_bind_ptrcall = nullptr;
    GDExtensionInterfaceObjectMethodBindCall object_method_bind_call = nullptr;
    GDExtensionMethodBindPtr methods[GODOTCSX_METHOD_COUNT] = {};
    GDExtensionInterfaceStringNameNewWithUtf8CharsAndLen string_name_new_with_utf8_chars_and_len = nullptr;
    GDExtensionPtrDestructor string_name_destroy = nullptr;
    int32_t (*string_name_to_utf8)(GDExtensionConstStringNamePtr, char *, int32_t) = nullptr;
    GDExtensionInterfaceVariantNewNil variant_new_nil = nullptr;
    GDExtensionInterfaceVariantDestroy variant_destroy = nullptr;
    GDExtensionVariantFromTypeConstructorFunc variant_from_string_name = nullptr;
    GDExtensionTypeFromVariantConstructorFunc variant_to_int = nullptr;
    uint32_t struct_size = 0;
    uint32_t methods_offset = 0;
    uint32_t method_count = GODOTCSX_METHOD_COUNT;
    uint32_t string_name_size = sizeof(StringName);
    uint32_t variant_size = sizeof(Variant);
    GDExtensionInterfaceStringNewWithUtf8CharsAndLen string_new_with_utf8_chars_and_len = nullptr;
    GDExtensionPtrDestructor string_destroy = nullptr;
    GDExtensionPtrConstructor array_new = nullptr;
    GDExtensionPtrDestructor array_destroy = nullptr;
    GDExtensionPtrDestructor callable_destroy = nullptr;
    GDExtensionInterfaceCallableCustomCreate2 callable_custom_create2 = nullptr;
    GDExtensionObjectPtr resource_loader_instance = nullptr;
    GDExtensionObjectPtr class_db_instance = nullptr;
    void *callable_token = nullptr;
    GDExtensionInterfaceRefGetObject ref_get_object = nullptr;
    GDExtensionInterfaceRefSetObject ref_set_object = nullptr;
    uint32_t ref_size = sizeof(Ref<Resource>);
    uint32_t string_size = sizeof(String);
    uint32_t callable_size = sizeof(Callable);
    uint32_t array_size = sizeof(Array);
    uint32_t runtime_variant = 0;
    uint32_t callable_custom_info_size = 0;
    uint32_t callable_custom_call_offset = 0;
    int32_t (*string_to_utf8)(GDExtensionConstStringPtr, char *, int32_t) = nullptr;
    void (*node_path_new_with_utf8)(GDExtensionUninitializedTypePtr, const char *, int32_t) = nullptr;
    GDExtensionPtrDestructor node_path_destroy = nullptr;
    uint32_t node_path_size = sizeof(NodePath);
    uint8_t (*is_instance_of_class)(GDExtensionConstObjectPtr, const char *, int32_t) = nullptr;
    int32_t (*save_write_text)(const char *, int32_t, const char *, int32_t) = nullptr;
    int32_t (*save_read_text)(const char *, int32_t, char *, int32_t) = nullptr;
    int32_t (*save_exists)(const char *, int32_t) = nullptr;
    int32_t (*save_delete)(const char *, int32_t) = nullptr;
    int32_t (*res_read_text)(const char *, int32_t, char *, int32_t) = nullptr;
    int32_t (*res_file_exists)(const char *, int32_t) = nullptr;
    int32_t (*host_audio_command)(int32_t, int32_t, int32_t) = nullptr;
    int32_t (*is_minigame_host)() = nullptr;
};

class MonoWasmHost;

class GodotCSXBenchSentinel : public Node {
    GDCLASS(GodotCSXBenchSentinel, Node);

    MonoWasmHost *host = nullptr;
    bool is_end = false;

protected:
    static void _bind_methods() {}
    void _notification(int p_what);

public:
    void configure(MonoWasmHost *p_host, bool p_is_end) {
        host = p_host;
        is_end = p_is_end;
    }
};

class MonoWasmHost : public Node {
    GDCLASS(MonoWasmHost, Node);

    struct AssemblyStorage {
        String name;
        PackedByteArray bytes;
    };
    Vector<AssemblyStorage> assemblies;
    static uint64_t peak_heap_bytes;
    bool booted = false;
    bool main_invoked = false;
    Vector<Node2D *> players;
    bool benchmark_enabled = false;
    bool exception_benchmark_enabled = false;
    bool script_benchmark_enabled = false;
    bool fault_injection_enabled = false;
    bool scene_soak_enabled = false;
    bool commercial_mode_enabled = false;
    int64_t main_loop_frame = 0;
    bool allocation_calibration_triggered = false;

    // STAGE1-016 scene-switching & memory soak state (O(1) per-round memory inside WASM)
    enum SoakPhase {
        SOAK_IDLE = 0,
        SOAK_LOAD_INITIAL_A,
        SOAK_WAIT_INITIAL_A,
        SOAK_PACING_WAIT,
        SOAK_A_ASYNC_START,
        SOAK_A_ASYNC_WAIT,
        SOAK_UNLOAD_A,
        SOAK_RECLAIM_A,
        SOAK_LOAD_B,
        SOAK_RUN_B,
        SOAK_UNLOAD_B,
        SOAK_RECLAIM_B,
        SOAK_LOAD_NEW_A,
        SOAK_SETTLE_NEW_A,
        SOAK_POST_TOUCH_WAIT,
        SOAK_FINAL_UNLOAD,
        SOAK_FINAL_RECLAIM,
        SOAK_DONE
    };
    SoakPhase soak_phase = SOAK_IDLE;
    String soak_host_boot_id;
    Node *soak_scene_slot = nullptr;
    Node *soak_active_scene = nullptr;
    ObjectID soak_active_obj_id;
    ObjectID soak_prev_a_obj_id;
    ObjectID soak_prev_b_obj_id;
    ObjectID soak_final_a_obj_id;
    int soak_target_rounds = 300;
    int soak_min_seconds = 600;
    int soak_warmup_rounds = 2;
    bool soak_post_gc_enabled = true;
    bool soak_post_touch_enabled = false;
    bool soak_post_touch_prompted = false;
    bool soak_post_touch_verified = false;
    uint64_t soak_post_touch_start_usec = 0;
    bool soak_in_warmup = true;
    int soak_warmup_done = 0;
    int soak_formal_round = 0;
    int soak_generation = 0;
    int soak_current_scenario = 0;
    int soak_phase_frames = 0;
    int soak_reclaim_frames = 0;
    int soak_round_reclaim_a = 0;
    int soak_round_reclaim_b = 0;
    int64_t soak_a_created_frame = 0;
    int64_t soak_a_queue_free_frame = 0;
    int64_t soak_a_freed_frame = 0;
    int64_t soak_b_created_frame = 0;
    int64_t soak_b_queue_free_frame = 0;
    int64_t soak_b_freed_frame = 0;
    int64_t soak_new_a_created_frame = 0;
    int soak_a_gen = 0;
    int soak_b_gen = 0;
    int soak_new_a_gen = 0;
    uint64_t soak_a_obj_raw = 0;
    uint64_t soak_b_obj_raw = 0;
    uint64_t soak_new_a_obj_raw = 0;
    uint64_t soak_formal_start_usec = 0;
    uint64_t soak_last_heartbeat_usec = 0;
    int64_t soak_prev_alloc_bytes = 0;
    int64_t soak_total_normal_frames = 0;
    int64_t soak_total_switch_frames = 0;
    int64_t soak_total_reclaim_frames = 0;
    double soak_slowest_normal_ms = 0.0;
    int soak_slowest_normal_round = 0;
    double soak_slowest_switch_ms = 0.0;
    int soak_slowest_switch_round = 0;
    double soak_slowest_reclaim_ms = 0.0;
    int soak_slowest_reclaim_round = 0;
    double soak_slowest_switch_op_ms = 0.0;
    int soak_slowest_switch_op_round = 0;
    double soak_slowest_reclaim_op_ms = 0.0;
    int soak_slowest_reclaim_op_round = 0;
    int soak_round_switch_frames = 0;
    double soak_round_switch_max_ms = 0.0;
    double soak_round_switch_op_max_ms = 0.0;
    double soak_round_switch_op_total_ms = 0.0;
    int soak_round_reclaim_frames = 0;
    double soak_round_reclaim_max_ms = 0.0;
    double soak_round_reclaim_op_max_ms = 0.0;
    double soak_round_reclaim_op_total_ms = 0.0;
    int soak_tail_normal_frames = 0;
    double soak_tail_normal_max_ms = 0.0;
    int soak_tail_switch_frames = 0;
    double soak_tail_switch_max_ms = 0.0;
    double soak_tail_switch_op_max_ms = 0.0;
    int soak_tail_reclaim_frames = 0;
    double soak_tail_reclaim_max_ms = 0.0;
    double soak_tail_reclaim_op_max_ms = 0.0;
    Vector<double> soak_round_normal_ms;
    int benchmark_frame = 0;
    int script_benchmark_frame = 0;
    uint64_t script_benchmark_frame_start_usec = 0;
    int64_t script_benchmark_frame_alloc_before = 0;
    int script_benchmark_calls_start = 0;
    int script_benchmark_notifs_start = 0;
    int script_benchmark_frame_calls_before = 0;
    int script_benchmark_frame_notifs_before = 0;
    Node *script_benchmark_container = nullptr;
    GodotCSXBenchSentinel *script_benchmark_start_sentinel = nullptr;
    GodotCSXBenchSentinel *script_benchmark_end_sentinel = nullptr;
    Node *fault_injection_container = nullptr;
    Node2D *fault_probe_node = nullptr;
    Node2D *fault_healthy_node = nullptr;
    int fault_injection_frame = 0;
    int fault_creates_before = 0;
    int fault_frees_before = 0;
    int fault_call_errors_before = 0;
    int fault_set_errors_before = 0;
    bool fault_set_rejected = false;
    bool fault_callable_triggered = false;
    bool fault_queue_free_requested = false;
    float fault_healthy_x_at_fault = 0.0f;
    int fault_healthy_post_frames = 0;
    int memory_sample_frame = 0;
    Array benchmark_samples;
    Array script_benchmark_samples;
    Vector<double> script_benchmark_tree_ms;
    Vector<double> script_benchmark_delta_ms;
    Vector<double> script_benchmark_alloc_bytes;
    Vector<int64_t> script_benchmark_raw_alloc_bytes;
    Vector<double> script_benchmark_raw_tree_usec;
    Vector<double> script_benchmark_raw_delta_ms;
    Vector<double> script_benchmark_raw_heap_bytes;
    Vector<int> script_benchmark_raw_frame_calls;
    Vector<int> script_benchmark_raw_frame_notifs;
    Timer *timer = nullptr;
    GodotCSXNativeApi native_api;

    using InitializeCallback = void (*)(GodotCSXNativeApi *);
    using CreatePlayerCallback = void (*)(void *);
    using ProcessPlayerCallback = void (*)(void *, double);
    using TimerTimeoutCallback = void (*)();
    using ScreenTouchCallback = void (*)(int32_t, int32_t, int32_t, double, double, double, double);
    using PumpMainLoopCallback = void (*)(int64_t);
    using GetAllocatedBytesCallback = int64_t (*)();
    using FaultControlCallback = int32_t (*)(int32_t);
    using SoakControlCallback = int32_t (*)(int32_t, int32_t, int32_t);
    using SoakSnapshotCallback = void (*)(int64_t *, int32_t);
    using PointerInputCallback = void (*)(int32_t, int32_t, double, double);
    using AppLifecycleCallback = void (*)(int32_t);

    InitializeCallback managed_initialize = nullptr;
    CreatePlayerCallback managed_create_player = nullptr;
    ProcessPlayerCallback managed_process_player = nullptr;
    TimerTimeoutCallback managed_timer_timeout = nullptr;
    TimerTimeoutCallback managed_eh_benchmark = nullptr;
    ScreenTouchCallback managed_on_touch = nullptr;
    PumpMainLoopCallback managed_pump_main_loop = nullptr;
    GetAllocatedBytesCallback managed_get_allocated_bytes = nullptr;
    TimerTimeoutCallback managed_run_allocation_calibration = nullptr;
    FaultControlCallback managed_fault_control = nullptr;
    SoakControlCallback managed_soak_control = nullptr;
    SoakSnapshotCallback managed_soak_snapshot = nullptr;
    SoakSnapshotCallback managed_soak_async_snapshot = nullptr;
    PointerInputCallback managed_on_pointer = nullptr;
    AppLifecycleCallback managed_on_app_lifecycle = nullptr;

    Dictionary build_soak_snapshot_dict();
    Dictionary build_soak_async_dict();
    void fail_scene_soak(const String &p_reason);
    void step_scene_soak(double p_delta_ms);

protected:
    static void _bind_methods();
    void _notification(int p_what);

public:
    virtual void input(const Ref<InputEvent> &p_event) override;
    void on_first_frame();
    void on_timer_timeout();
    void on_script_benchmark_frame_begin();
    void on_script_benchmark_frame_end(double p_delta);
    bool boot();
    void pump();
    static uint64_t get_peak_heap_bytes() { return peak_heap_bytes; }
    static void register_script_class_cache();
    bool is_booted() const { return booted; }
    bool is_main_invoked() const { return main_invoked; }
};
