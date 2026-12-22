#import "GdotTlsPinningObjCBridge.h"
#import <objc/runtime.h>

#if __has_include(<React/RCTHTTPRequestHandler.h>)
#import <React/RCTHTTPRequestHandler.h>
#define GDOT_HAS_RCT_HTTP_HANDLER 1
#else
#define GDOT_HAS_RCT_HTTP_HANDLER 0
#endif

#if __has_include(<React/RCTReloadCommand.h>)
#import <React/RCTReloadCommand.h>
#define GDOT_HAS_RCT_RELOAD_COMMAND 1
#else
#define GDOT_HAS_RCT_RELOAD_COMMAND 0
#endif

static const void *kGdotPinnedHostKey = &kGdotPinnedHostKey;
static const void *kGdotPinnedPortKey = &kGdotPinnedPortKey;

static GdotIsHostPinnedBlock sIsHostPinned = nil;
static GdotEvaluateTrustBlock sEvaluateTrust = nil;
static BOOL sInstalled = NO;

static id (*origSRInitWithRequestProtocols)(id, SEL, NSURLRequest *, NSArray *) = NULL;
static BOOL (*origSREvaluateServerTrust)(id, SEL, SecTrustRef, NSString *) = NULL;

static void gdotAttachPinTargetToPolicy(id socket, NSURL *url) {
  if (!socket || !url || !url.host) {
    return;
  }
  NSString *scheme = url.scheme.lowercaseString;
  if (![scheme isEqualToString:@"wss"] && ![scheme isEqualToString:@"https"]) {
    return;
  }
  id policy = nil;
  @try {
    policy = [socket valueForKey:@"_securityPolicy"];
  } @catch (__unused NSException *ex) {
    policy = nil;
  }
  if (!policy) {
    return;
  }
  NSInteger port = url.port ? url.port.integerValue : 443;
  objc_setAssociatedObject(policy, kGdotPinnedHostKey, url.host.lowercaseString, OBJC_ASSOCIATION_COPY_NONATOMIC);
  objc_setAssociatedObject(policy, kGdotPinnedPortKey, @(port), OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

static id gdotSwizzledSRInitWithRequestProtocols(id self, SEL _cmd, NSURLRequest *request, NSArray *protocols) {
  id socket = origSRInitWithRequestProtocols(self, _cmd, request, protocols);
  gdotAttachPinTargetToPolicy(socket, request.URL);
  return socket;
}

static BOOL gdotSwizzledSREvaluateServerTrust(id self, SEL _cmd, SecTrustRef serverTrust, NSString *domain) {
  NSString *assocHost = objc_getAssociatedObject(self, kGdotPinnedHostKey);
  NSNumber *assocPort = objc_getAssociatedObject(self, kGdotPinnedPortKey);
  NSString *host = assocHost ?: (domain ? domain.lowercaseString : nil);
  NSInteger port = assocPort ? assocPort.integerValue : 443;

  if (host && sIsHostPinned && sEvaluateTrust && sIsHostPinned(host, port)) {
    return sEvaluateTrust(serverTrust, host, port);
  }
  return origSREvaluateServerTrust(self, _cmd, serverTrust, domain);
}

static void gdotInstallSocketRocketHooks(void) {
  Class srWebSocketClass = NSClassFromString(@"SRWebSocket");
  Class srSecurityPolicyClass = NSClassFromString(@"SRSecurityPolicy");
  if (!srWebSocketClass || !srSecurityPolicyClass) {
    return;
  }

  SEL initSel = NSSelectorFromString(@"initWithURLRequest:protocols:");
  Method initMethod = class_getInstanceMethod(srWebSocketClass, initSel);
  if (initMethod && !origSRInitWithRequestProtocols) {
    origSRInitWithRequestProtocols = (id (*)(id, SEL, NSURLRequest *, NSArray *))method_getImplementation(initMethod);
    method_setImplementation(initMethod, (IMP)gdotSwizzledSRInitWithRequestProtocols);
  }

  SEL evalSel = NSSelectorFromString(@"evaluateServerTrust:forDomain:");
  Method evalMethod = class_getInstanceMethod(srSecurityPolicyClass, evalSel);
  if (evalMethod && !origSREvaluateServerTrust) {
    origSREvaluateServerTrust = (BOOL (*)(id, SEL, SecTrustRef, NSString *))method_getImplementation(evalMethod);
    method_setImplementation(evalMethod, (IMP)gdotSwizzledSREvaluateServerTrust);
  }
}

@implementation GdotTlsPinningObjCBridge

+ (void)installWithProtocolClass:(Class)protocolClass
                    isHostPinned:(GdotIsHostPinnedBlock)isHostPinned
                   evaluateTrust:(GdotEvaluateTrustBlock)evaluateTrust {
  @synchronized(self) {
    sIsHostPinned = [isHostPinned copy];
    sEvaluateTrust = [evaluateTrust copy];
    if (sInstalled) {
      return;
    }
    sInstalled = YES;
  }

  [NSURLProtocol registerClass:protocolClass];

#if GDOT_HAS_RCT_HTTP_HANDLER
  RCTSetCustomNSURLSessionConfigurationProvider(^NSURLSessionConfiguration *{
    NSURLSessionConfiguration *configuration = [NSURLSessionConfiguration defaultSessionConfiguration];
    NSDictionary *infoDictionary = [[NSBundle mainBundle] infoDictionary];
    NSNumber *useWifiOnly = [infoDictionary objectForKey:@"ReactNetworkForceWifiOnly"];
    if (useWifiOnly) {
      configuration.allowsCellularAccess = ![useWifiOnly boolValue];
    }
    configuration.HTTPShouldSetCookies = YES;
    configuration.HTTPCookieAcceptPolicy = NSHTTPCookieAcceptPolicyAlways;
    configuration.HTTPCookieStorage = [NSHTTPCookieStorage sharedHTTPCookieStorage];

    NSMutableArray<Class> *protocols = configuration.protocolClasses
      ? [configuration.protocolClasses mutableCopy]
      : [NSMutableArray array];
    if (![protocols containsObject:protocolClass]) {
      [protocols insertObject:protocolClass atIndex:0];
    }
    configuration.protocolClasses = protocols;
    return configuration;
  });
#endif

  gdotInstallSocketRocketHooks();
}

+ (BOOL)reloadReactNativeWithReason:(NSString *)reason {
#if GDOT_HAS_RCT_RELOAD_COMMAND
  dispatch_async(dispatch_get_main_queue(), ^{
    RCTTriggerReloadCommandListeners(reason ?: @"Server profile changed");
  });
  return YES;
#else
  return NO;
#endif
}

@end
