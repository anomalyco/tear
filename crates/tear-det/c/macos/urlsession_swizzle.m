#import <Foundation/Foundation.h>
#import <CFNetwork/CFNetwork.h>
#import <objc/runtime.h>
#include <stdlib.h>

extern void tear_note_cfproxy_hook(void);
extern void tear_note_ident_hook(void);

static IMP g_orig_ephemeral = NULL;
static IMP g_orig_default = NULL;
static NSDictionary *g_proxy_dict = nil;

static NSString *tear_swizzled_hostName(id self, SEL _cmd) {
    (void)self; (void)_cmd;
    tear_note_ident_hook();
    return @"tear-node";
}

void tear_install_objc_ident_swizzle(void) {
    @autoreleasepool {
        Class baseCls = [NSProcessInfo class];
        Method mBase = class_getInstanceMethod(baseCls, @selector(hostName));
        if (mBase) method_setImplementation(mBase, (IMP)tear_swizzled_hostName);
        id inst = [NSProcessInfo processInfo];
        if (inst) {
            Class rtCls = object_getClass(inst);
            if (rtCls && rtCls != baseCls) {
                Method mSub = class_getInstanceMethod(rtCls, @selector(hostName));
                if (mSub) method_setImplementation(mSub, (IMP)tear_swizzled_hostName);
            }
        }
    }
}

static NSURLSessionConfiguration *tear_swizzled_ephemeral(id self, SEL _cmd) {
    NSURLSessionConfiguration *cfg = ((NSURLSessionConfiguration *(*)(id, SEL))g_orig_ephemeral)(self, _cmd);
    if (cfg && g_proxy_dict) {
        cfg.connectionProxyDictionary = g_proxy_dict;
        tear_note_cfproxy_hook();
    }
    return cfg;
}

static NSURLSessionConfiguration *tear_swizzled_default(id self, SEL _cmd) {
    NSURLSessionConfiguration *cfg = ((NSURLSessionConfiguration *(*)(id, SEL))g_orig_default)(self, _cmd);
    if (cfg && g_proxy_dict) {
        cfg.connectionProxyDictionary = g_proxy_dict;
        tear_note_cfproxy_hook();
    }
    return cfg;
}

void tear_install_objc_urlsession_swizzle(uint16_t proxy_port) {
    if (proxy_port == 0) return;
    @autoreleasepool {
        NSNumber *p = @(proxy_port);
        g_proxy_dict = @{
            (NSString *)kCFNetworkProxiesHTTPEnable: @1,
            (NSString *)kCFNetworkProxiesHTTPProxy: @"127.0.0.1",
            (NSString *)kCFNetworkProxiesHTTPPort: p,
            (NSString *)kCFNetworkProxiesHTTPSEnable: @1,
            (NSString *)kCFNetworkProxiesHTTPSProxy: @"127.0.0.1",
            (NSString *)kCFNetworkProxiesHTTPSPort: p,
        };
        Class cls = [NSURLSessionConfiguration class];
        Method m1 = class_getClassMethod(cls, @selector(ephemeralSessionConfiguration));
        if (m1) g_orig_ephemeral = method_setImplementation(m1, (IMP)tear_swizzled_ephemeral);
        Method m2 = class_getClassMethod(cls, @selector(defaultSessionConfiguration));
        if (m2) g_orig_default = method_setImplementation(m2, (IMP)tear_swizzled_default);
    }
}
