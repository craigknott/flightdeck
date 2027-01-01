use std::fmt::Write;

fn abi(name: &str) -> (&'static str, &'static str) {
    match name {
        "void" => ("void", "()"),
        "bool" => ("bool", "bool"),
        "u8" => ("uint8_t", "u8"),
        "u16" => ("uint16_t", "u16"),
        "u32" => ("uint32_t", "u32"),
        "u64" => ("uint64_t", "u64"),
        "i32" => ("int32_t", "i32"),
        "usize" => ("size_t", "usize"),
        "Text" => ("const char*", "*const core::ffi::c_char"),
        "Bytes" => ("const uint8_t*", "*const u8"),
        "Buf" => ("uint8_t*", "*mut u8"),
        "Object" => ("void*", "*mut core::ffi::c_void"),
        "Out" => ("void**", "*mut *mut core::ffi::c_void"),
        "Mapped" => ("const void**", "*mut *const u8"),
        "Handle" => ("spi_flash_mmap_handle_t*", "*mut u32"),
        "Timer" => ("esp_timer_cb_t", "extern \"C\" fn(*mut core::ffi::c_void)"),
        "Notify" => (
            "WiFiEventSysCb",
            "unsafe extern \"C\" fn(*mut core::ffi::c_void)",
        ),
        "Handler" => (
            "HttpHandler",
            "unsafe extern \"C\" fn(*mut core::ffi::c_void) -> i32",
        ),
        "Partition" => ("const esp_partition_t*", "*const core::ffi::c_void"),
        "State" => ("esp_ota_img_states_t*", "*mut u32"),
        "Client" => ("WiFiClient*", "*mut core::ffi::c_void"),
        "Secure" => ("Secure*", "*mut core::ffi::c_void"),
        "Datagram" => ("WiFiUDP*", "*mut core::ffi::c_void"),
        "Preferences" => ("Preferences*", "*mut core::ffi::c_void"),
        "Address" => ("IPAddress*", "*mut core::ffi::c_void"),
        "Event" => ("arduino_event_t*", "*mut core::ffi::c_void"),
        "Guard" => ("std::mutex*", "*mut core::ffi::c_void"),
        "Ecc" => ("qrcodegen_Ecc", "i32"),
        "Mask" => ("qrcodegen_Mask", "i32"),
        "Reset" => ("esp_reset_reason_t", "i32"),
        "Task" => ("TaskHandle_t", "*mut core::ffi::c_void"),
        "Destination" => ("void*", "*mut u8"),
        "Source" => ("const void*", "*const u8"),
        "AlarmHandle" => ("esp_timer_handle_t*", "*mut *mut core::ffi::c_void"),
        "Hash" => ("mbedtls_sha256_context*", "*mut core::ffi::c_void"),
        "Alarm" => ("esp_timer_create_args_t*", "*mut core::ffi::c_void"),
        "Panel" => ("MatrixPanel_I2S_DMA*", "*mut core::ffi::c_void"),
        "Config" => ("HUB75_I2S_CFG*", "*mut core::ffi::c_void"),
        "Pins" => ("const int8_t*", "*const i8"),
        "Web" => ("httpd_config_t*", "*mut core::ffi::c_void"),
        "Route" => ("httpd_uri_t*", "*mut core::ffi::c_void"),
        "Request" => ("httpd_req_t*", "*mut core::ffi::c_void"),
        _ => panic!("unknown ABI type {name}"),
    }
}

pub fn generate(bench: bool) -> (String, String) {
    let mut cpp = String::new();
    for header in [
        "Arduino.h",
        "WiFi.h",
        "WiFiClientSecure.h",
        "WiFiUdp.h",
        "Preferences.h",
        "Update.h",
        "esp_timer.h",
        "esp_log.h",
        "esp_task_wdt.h",
        "esp_ota_ops.h",
        "esp_partition.h",
        "mbedtls/sha256.h",
        "type_traits",
        "cstddef",
        "mutex",
        "new",
        "esp_http_server.h",
        "ESP32-HUB75-MatrixPanel-I2S-DMA.h",
        "qrcodegen.h",
    ] {
        writeln!(cpp, "#include <{header}>").unwrap();
    }
    cpp.push_str("template<class T, class... Args> static T* allocate(Args&... args) noexcept { try { return new(std::nothrow) T(args...); } catch (const std::bad_alloc&) { return nullptr; } }\n");
    cpp.push_str("struct Secure : WiFiClientSecure { using WiFiClientSecure::sslclient; };\n");
    cpp.push_str("using HttpHandler = decltype(httpd_uri_t::handler);\n");
    cpp.push_str("static_assert(sizeof(esp_ota_img_states_t)==4 && sizeof(spi_flash_mmap_handle_t)==4, \"ESP ABI\");\n");
    cpp.push_str("static_assert(sizeof(HUB75_I2S_CFG::i2s_pins)==14 && HUB75_I2S_CFG::HZ_16M==16000000, \"HUB75 ABI\");\n");
    cpp.push_str("extern \"C\" void fd_copy(const char*,size_t,uint8_t*,size_t);\n");
    cpp.push_str("static_assert(sizeof(esp_reset_reason_t)==4 && sizeof(esp_err_t)==4 && sizeof(bool)==1, \"C ABI\");\n");
    cpp.push_str("static_assert(sizeof(qrcodegen_Ecc)==4 && sizeof(qrcodegen_Mask)==4 && qrcodegen_Ecc_LOW==0 && qrcodegen_Mask_AUTO==-1, \"QR ABI\");\n");
    cpp.push_str("static_assert(qrcodegen_BUFFER_LEN_FOR_VERSION(3) == 107, \"QR buffer\");\n");
    cpp.push_str("static_assert(std::is_same<decltype(HUB75_I2S_CFG::min_refresh_rate), uint8_t>::value, \"refresh rate width\");\n");
    if !bench {
        for (name, value) in [
            ("ESP_ERR_NOT_FOUND", 0x105),
            ("ESP_ERR_NOT_SUPPORTED", 0x106),
            ("ESP_RST_POWERON", 1),
            ("ESP_OTA_IMG_NEW", 0),
            ("ESP_OTA_IMG_PENDING_VERIFY", 1),
            ("ESP_OTA_IMG_VALID", 2),
            ("ESP_OTA_IMG_INVALID", 3),
            ("ESP_OTA_IMG_ABORTED", 4),
            ("WIFI_SCAN_RUNNING", -1),
            ("WIFI_REASON_AUTH_EXPIRE", 2),
            ("WIFI_REASON_ASSOC_LEAVE", 8),
            ("WIFI_REASON_MIC_FAILURE", 14),
            ("WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT", 15),
            ("WIFI_REASON_BEACON_TIMEOUT", 200),
            ("WIFI_REASON_NO_AP_FOUND", 201),
            ("WIFI_REASON_AUTH_FAIL", 202),
            ("WIFI_REASON_HANDSHAKE_TIMEOUT", 204),
        ] {
            writeln!(cpp, "static_assert({name} == {value}, \"{name}\");").unwrap();
        }
        cpp.push_str("#ifndef NO_GFX\n#error NO_GFX must be defined\n#endif\n");
    }
    for (offset, field) in [
        "r1", "g1", "b1", "r2", "g2", "b2", "a", "b", "c", "d", "e", "lat", "oe", "clk",
    ]
    .iter()
    .enumerate()
    {
        writeln!(cpp, "static_assert(offsetof(HUB75_I2S_CFG::i2s_pins, {field}) == {offset}, \"pin {field}\");").unwrap();
    }
    for ty in [
        "esp_timer_create_args_t",
        "httpd_config_t",
        "httpd_uri_t",
        "HUB75_I2S_CFG",
    ] {
        writeln!(
            cpp,
            "static_assert(std::is_trivially_destructible<{ty}>::value, \"{ty} destructor\");"
        )
        .unwrap();
    }
    let mut rust = String::new();
    for (name, ty, bytes) in [
        ("Mutex", "std::mutex", if bench { 128 } else { 8 }),
        ("Nvs", "Preferences", if bench { 128 } else { 8 }),
        ("Tcp", "WiFiClient", if bench { 128 } else { 48 }),
        ("Udp", "WiFiUDP", if bench { 256 } else { 56 }),
        ("Sha", "mbedtls_sha256_context", 120),
        ("TimerArgs", "esp_timer_create_args_t", 64),
        ("Ip", "IPAddress", 32),
        ("PanelConfig", "HUB75_I2S_CFG", 64),
        ("WebConfig", "httpd_config_t", 192),
        ("Uri", "httpd_uri_t", 64),
    ] {
        writeln!(
            cpp,
            "static_assert(sizeof({ty}) <= {bytes} && alignof({ty}) <= 8, \"{name} storage\");"
        )
        .unwrap();
        writeln!(rust, "pub type {name} = super::Storage<{bytes}>;").unwrap();
    }
    rust.push_str("unsafe extern \"C\" {\n");
    macro_rules! direct {
        ($($name:ident($($arg:ident:$ty:ident),*) -> $out:ident;)*) => {$({
            let args: &[(&str,&str)] = &[$((stringify!($arg),stringify!($ty))),*];
            let name=stringify!($name);
            let (cr,rr)=abi(stringify!($out));
            let c=args.iter().map(|(_,ty)|abi(ty).0).collect::<Vec<_>>().join(", ");
            let r=args.iter().map(|(arg,ty)|format!("{}: {}",arg,abi(ty).1)).collect::<Vec<_>>().join(", ");
            writeln!(cpp, "static_assert(std::is_same<decltype(&{name}), {cr}(*)({c})>::value, \"{name} signature\");").unwrap();
            writeln!(rust, "pub fn {name}({r}) -> {rr};").unwrap();
        })*};
    }
    direct! {
        qrcodegen_encodeText(text:Text,temp:Buf,qr:Buf,ecc:Ecc,min:i32,max:i32,mask:Mask,boost:bool) -> bool;
        qrcodegen_getModule(qr:Bytes,x:i32,y:i32) -> bool;
        esp_random() -> u32;
        esp_reset_reason() -> Reset;
        esp_task_wdt_init(seconds:u32,panics:bool) -> i32;
        esp_task_wdt_add(task:Task) -> i32;
        esp_task_wdt_reset() -> i32;
        esp_partition_read(p:Partition,at:usize,b:Destination,n:usize) -> i32;
        esp_partition_write(p:Partition,at:usize,b:Source,n:usize) -> i32;
        esp_partition_erase_range(p:Partition,at:usize,n:usize) -> i32;
        esp_ota_get_running_partition() -> Partition;
        esp_ota_get_app_partition_count() -> u8;
        esp_ota_mark_app_valid_cancel_rollback() -> i32;
        esp_ota_mark_app_invalid_rollback_and_reboot() -> i32;
        mbedtls_sha256_ret(b:Bytes,n:usize,out:Buf,is224:i32) -> i32;
        mbedtls_sha256_init(p:Hash) -> void;
        mbedtls_sha256_free(p:Hash) -> void;
        mbedtls_sha256_starts_ret(p:Hash,is224:i32) -> i32;
        mbedtls_sha256_update_ret(p:Hash,b:Bytes,n:usize) -> i32;
        mbedtls_sha256_finish_ret(p:Hash,out:Buf) -> i32;
    }
    macro_rules! api {
        ($($name:ident($($arg:ident:$ty:ident),*) -> $out:ident = $expression:literal;)*) => {$({
            let args: &[(&str,&str)]=&[$((stringify!($arg),stringify!($ty))),*];
            let name=stringify!($name);
            let result=stringify!($out);
            let expr=$expression;
            assert!(!expr.contains([';','?','{','}']) && !expr.contains("fd_"));
            let (cr,rr)=if result=="String" {abi("void")} else {abi(result)};
            let mut c=args.iter().map(|(arg,ty)|format!("{} {arg}",abi(ty).0)).collect::<Vec<_>>();
            let mut r=args.iter().map(|(arg,ty)|format!("{arg}: {}",abi(ty).1)).collect::<Vec<_>>();
            let code=match result {
                "String"=>{
                    c.push("uint8_t* out, size_t capacity".into());
                    r.push("out: *mut u8, capacity: usize".into());
                    format!("const String value = {expr}; fd_copy(value.c_str(),value.length(),out,capacity)")
                },
                "void"=>expr.to_owned(),
                _=>format!("return {expr}"),
            };
            writeln!(cpp,"extern \"C\" {cr} vendor_{name}({}) noexcept {{ {code}; }}",c.join(", ")).unwrap();
            writeln!(rust,"#[link_name=\"vendor_{name}\"] pub fn {name}({}) -> {rr};",r.join(", ")).unwrap();
        })*};
    }
    api! {
        millis() -> u32 = "millis()";
        delay(ms:u32) -> void = "delay(ms)";
        serial_timeout(ms:u32) -> void = "Serial.setTxTimeoutMs(ms)";
        serial_begin(baud:u32) -> void = "Serial.begin(baud)";
        println(s:Text) -> void = "Serial.println(s)";
        mac() -> u64 = "ESP.getEfuseMac()";
        heap() -> u32 = "ESP.getFreeHeap()";
        low() -> u32 = "ESP.getMinFreeHeap()";
        block() -> u32 = "ESP.getMaxAllocHeap()";
        restart() -> void = "ESP.restart()";
        pullup(pin:u8) -> void = "pinMode(pin, INPUT_PULLUP)";
        pin(pin:u8) -> i32 = "digitalRead(pin)";
        alarm_init(p:Object) -> void = "new(p) esp_timer_create_args_t()";
        alarm_name(p:Alarm,s:Text) -> void = "p->name = s";
        alarm_callback(p:Alarm,cb:Timer) -> void = "p->callback = cb";
        alarm_create(p:Alarm,t:AlarmHandle) -> i32 = "esp_timer_create(p,t)";
        alarm_start(t:Object,period:u64) -> i32 = "esp_timer_start_periodic(static_cast<esp_timer_handle_t>(t),period)";
        mutex_init(p:Object) -> void = "new(p) std::mutex()";
        lock(p:Guard) -> void = "p->lock()";
        unlock(p:Guard) -> void = "p->unlock()";
        persistent(on:bool) -> void = "WiFi.persistent(on)";
        hostname(s:Text) -> void = "WiFi.setHostname(s)";
        sleep(on:bool) -> void = "WiFi.setSleep(on)";
        all_channels() -> i32 = "WIFI_ALL_CHANNEL_SCAN";
        fast_scan() -> i32 = "WIFI_FAST_SCAN";
        by_signal() -> i32 = "WIFI_CONNECT_AP_BY_SIGNAL";
        by_security() -> i32 = "WIFI_CONNECT_AP_BY_SECURITY";
        scan_method(n:i32) -> void = "WiFi.setScanMethod(wifi_scan_method_t(n))";
        sort_method(n:i32) -> void = "WiFi.setSortMethod(wifi_sort_method_t(n))";
        on_event(cb:Notify) -> void = "WiFi.onEvent(cb)";
        event_id(p:Event) -> i32 = "p->event_id";
        reason(p:Event) -> i32 = "p->event_info.wifi_sta_disconnected.reason";
        disconnect_event() -> i32 = "ARDUINO_EVENT_WIFI_STA_DISCONNECTED";
        got_ip_event() -> i32 = "ARDUINO_EVENT_WIFI_STA_GOT_IP";
        ap_start_event() -> i32 = "ARDUINO_EVENT_WIFI_AP_START";
        ap_stop_event() -> i32 = "ARDUINO_EVENT_WIFI_AP_STOP";
        ap_join_event() -> i32 = "ARDUINO_EVENT_WIFI_AP_STACONNECTED";
        ap_left_event() -> i32 = "ARDUINO_EVENT_WIFI_AP_STADISCONNECTED";
        ap_ip_event() -> i32 = "ARDUINO_EVENT_WIFI_AP_STAIPASSIGNED";
        wifi_info() -> void = "esp_log_level_set(\"wifi\", ESP_LOG_INFO)";
        sta_mode() -> i32 = "WIFI_STA";
        ap_sta_mode() -> i32 = "WIFI_AP_STA";
        mode(n:i32) -> void = "WiFi.mode(wifi_mode_t(n))";
        disconnect() -> void = "WiFi.disconnect()";
        join(name:Text,pass:Text) -> void = "WiFi.begin(name,pass)";
        status() -> i32 = "WiFi.status()";
        connected_status() -> i32 = "WL_CONNECTED";
        ip() -> u32 = "WiFi.localIP()";
        subnet() -> u32 = "WiFi.subnetMask()";
        signal() -> i32 = "WiFi.RSSI()";
        channel() -> i32 = "WiFi.channel()";
        ssid() -> String = "WiFi.SSID()";
        auto_reconnect(on:bool) -> void = "WiFi.setAutoReconnect(on)";
        scan_delete() -> void = "WiFi.scanDelete()";
        scan(background:bool,hidden:bool,passive:bool,ms:u32,ch:u8,ssid:Text) -> i32 = "WiFi.scanNetworks(background,hidden,passive,ms,ch,ssid)";
        scan_complete() -> i32 = "WiFi.scanComplete()";
        scan_name(i:i32) -> String = "WiFi.SSID(i)";
        scan_signal(i:i32) -> i32 = "WiFi.RSSI(i)";
        scan_auth(i:i32) -> i32 = "WiFi.encryptionType(i)";
        open_auth() -> i32 = "WIFI_AUTH_OPEN";
        ap(name:Text,pass:Text,ch:u8,hidden:u8,clients:u8) -> void = "WiFi.softAP(name,pass,ch,hidden,clients)";
        ap_off(off:bool) -> void = "WiFi.softAPdisconnect(off)";
        ap_ip() -> u32 = "WiFi.softAPIP()";
        phones() -> u8 = "WiFi.softAPgetStationNum()";
        ip_init(p:Object) -> void = "new(p) IPAddress()";
        ip_drop(p:Address) -> void = "p->~IPAddress()";
        resolve(host:Text,p:Address) -> bool = "WiFi.hostByName(host,*p)";
        address(p:Address) -> u32 = "*p";
        client_init(p:Object) -> void = "new(p) WiFiClient()";
        connect(p:Client,host:Text,port:u16,ms:u32) -> bool = "p->connect(host,port,ms)";
        no_delay(p:Client,on:bool) -> void = "p->setNoDelay(on)";
        tls_new() -> Secure = "allocate<Secure>()";
        tls_delete(p:Secure) -> void = "delete p";
        tls_client(p:Secure) -> Client = "p";
        tls_timeout(p:Secure,n:u32) -> void = "p->setTimeout(n)";
        tls_handshake(p:Secure,n:u32) -> void = "p->setHandshakeTimeout(n)";
        tls_write_ms(p:Secure,n:u32) -> void = "p->sslclient->socket_timeout = n";
        tls_connect(p:Secure,ip:u32,port:u16,host:Text,roots:Text,cert:Text,key:Text) -> bool = "p->connect(IPAddress(ip),port,host,roots,cert,key)";
        stop(p:Client) -> void = "p->stop()";
        write_socket(p:Client,b:Bytes,n:usize) -> usize = "p->write(b,n)";
        available(p:Client) -> i32 = "p->available()";
        connected(p:Client) -> bool = "p->connected()";
        read(p:Client,b:Buf,n:usize) -> i32 = "p->read(b,n)";
        read_byte(p:Client) -> i32 = "p->read()";
        udp_init(p:Object) -> void = "new(p) WiFiUDP()";
        udp_begin(p:Datagram,port:u16) -> bool = "p->begin(port)";
        udp_stop(p:Datagram) -> void = "p->stop()";
        packet(p:Datagram,ip:u32,port:u16) -> bool = "p->beginPacket(IPAddress(ip),port)";
        udp_write(p:Datagram,b:Bytes,n:usize) -> void = "p->write(b,n)";
        udp_end(p:Datagram) -> void = "p->endPacket()";
        parse(p:Datagram) -> i32 = "p->parsePacket()";
        udp_read(p:Datagram,b:Buf,n:usize) -> i32 = "p->read(b,n)";
        remote(p:Datagram) -> u32 = "p->remoteIP()";
        port(p:Datagram) -> u16 = "p->remotePort()";
        flush(p:Datagram) -> void = "p->flush()";
    }
    api! {
        prefs_init(p:Object) -> void = "new(p) Preferences()";
        prefs_begin(p:Preferences,name:Text,ro:bool) -> bool = "p->begin(name,ro)";
        has(p:Preferences,key:Text) -> bool = "p->isKey(key)";
        remove(p:Preferences,key:Text) -> bool = "p->remove(key)";
        string(p:Preferences,key:Text) -> String = "p->getString(key)";
        put(p:Preferences,key:Text,s:Text) -> usize = "p->putString(key,s)";
        byte(p:Preferences,key:Text) -> u8 = "p->getUChar(key)";
        set_byte(p:Preferences,key:Text,b:u8) -> usize = "p->putUChar(key,b)";
        size(p:Preferences,key:Text) -> usize = "p->getBytesLength(key)";
        bytes(p:Preferences,key:Text,b:Buf,n:usize) -> usize = "p->getBytes(key,b,n)";
        set_bytes(p:Preferences,key:Text,b:Bytes,n:usize) -> usize = "p->putBytes(key,b,n)";
        partition_address(p:Partition) -> u32 = "p->address";
        partition_size(p:Partition) -> u32 = "p->size";
        encrypted(p:Partition) -> bool = "p->encrypted";
        subtype(p:Partition) -> u32 = "p->subtype";
        first_ota() -> u32 = "ESP_PARTITION_SUBTYPE_APP_OTA_MIN";
        spiffs() -> i32 = "ESP_PARTITION_SUBTYPE_DATA_SPIFFS";
        otadata() -> i32 = "ESP_PARTITION_SUBTYPE_DATA_OTA";
        data_partition(kind:i32) -> Partition = "esp_partition_find_first(ESP_PARTITION_TYPE_DATA,esp_partition_subtype_t(kind),nullptr)";
        map(p:Partition,offset:usize,n:usize,out:Mapped,h:Handle) -> i32 = "esp_partition_mmap(p,offset,n,SPI_FLASH_MMAP_DATA,out,h)";
        ota_state(p:Partition,out:State) -> i32 = "esp_ota_get_state_partition(p,out)";
        update_begin(n:usize) -> bool = "Update.begin(n)";
        update_write(b:Buf,n:usize) -> usize = "Update.write(b,n)";
        update_abort() -> void = "Update.abort()";
        update_end() -> bool = "Update.end()";
        update_error() -> Text = "Update.errorString()";
        hash_init(p:Object) -> void = "new(p) mbedtls_sha256_context()";
        config(p:Object,w:u16,h:u16,chain:u16) -> void = "new(p) HUB75_I2S_CFG(w,h,chain)";
        pins(p:Config,bus:Pins) -> void = "memcpy(&p->gpio,bus,sizeof(p->gpio))";
        double_buffer(p:Config,on:bool) -> void = "p->double_buff = on";
        hz_16m() -> u32 = "HUB75_I2S_CFG::HZ_16M";
        frequency(p:Config,hz:u32) -> void = "p->i2sspeed = static_cast<decltype(p->i2sspeed)>(hz)";
        refresh(p:Config,hz:u8) -> void = "p->min_refresh_rate = hz";
        latch(p:Config,n:u8) -> void = "p->latch_blanking = n";
        phase(p:Config,on:bool) -> void = "p->clkphase = on";
        panel_new(p:Config) -> Panel = "allocate<MatrixPanel_I2S_DMA>(*p)";
        begin(p:Panel) -> bool = "p->begin()";
        pixel(p:Panel,x:u16,y:u16,r:u8,g:u8,b:u8) -> void = "p->drawPixelRGB888(x,y,r,g,b)";
        flip(p:Panel) -> void = "p->flipDMABuffer()";
        brightness(p:Panel,n:u8) -> void = "p->setBrightness8(n)";
        web_defaults(p:Object) -> void = "new(p) httpd_config_t HTTPD_DEFAULT_CONFIG()";
        web_stack(p:Web,n:u32) -> void = "p->stack_size = n";
        web_lru(p:Web,on:bool) -> void = "p->lru_purge_enable = on";
        web_wildcard(p:Web) -> void = "p->uri_match_fn = httpd_uri_match_wildcard";
        web_start(out:Out,p:Web) -> i32 = "httpd_start(out,p)";
        web_stop(web:Object) -> i32 = "httpd_stop(web)";
        route_init(p:Object) -> void = "new(p) httpd_uri_t()";
        route_path(p:Route,path:Text) -> void = "p->uri = path";
        post() -> i32 = "HTTP_POST";
        get() -> i32 = "HTTP_GET";
        route_method(p:Route,method:i32) -> void = "p->method = httpd_method_t(method)";
        route_handler(p:Route,cb:Handler) -> void = "p->handler = cb";
        route_context(p:Route,ctx:Object) -> void = "p->user_ctx = ctx";
        register(web:Object,p:Route) -> i32 = "httpd_register_uri_handler(web,p)";
        context(p:Request) -> Object = "p->user_ctx";
        query_size(p:Request) -> usize = "httpd_req_get_url_query_len(p)";
        content_len(p:Request) -> usize = "p->content_len";
        receive(p:Request,out:Buf,n:usize) -> i32 = "httpd_req_recv(p,reinterpret_cast<char*>(out),n)";
        response_status(p:Request,status:Text) -> i32 = "httpd_resp_set_status(p,status)";
        response_type(p:Request,kind:Text) -> i32 = "httpd_resp_set_type(p,kind)";
        response_header(p:Request,key:Text,value:Text) -> i32 = "httpd_resp_set_hdr(p,key,value)";
        send(p:Request,b:Bytes,n:usize) -> i32 = "httpd_resp_send(p,reinterpret_cast<const char*>(b),n)";
    }
    rust.push_str("}\n");
    (rust, cpp)
}
