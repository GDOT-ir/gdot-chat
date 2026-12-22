#import <Foundation/Foundation.h>
#import <Security/Security.h>

NS_ASSUME_NONNULL_BEGIN

typedef BOOL (^GdotIsHostPinnedBlock)(NSString *host, NSInteger port);
typedef BOOL (^GdotEvaluateTrustBlock)(SecTrustRef serverTrust, NSString *host, NSInteger port);

/// Objective-C runtime bridge installing SPKI pinning on React Native HTTP (fetch/XHR),
/// SocketRocket WebSocket (SignalR), and exposing RN reload for iOS profile switching.
@interface GdotTlsPinningObjCBridge : NSObject

+ (void)installWithProtocolClass:(Class)protocolClass
                    isHostPinned:(GdotIsHostPinnedBlock)isHostPinned
                   evaluateTrust:(GdotEvaluateTrustBlock)evaluateTrust;

+ (BOOL)reloadReactNativeWithReason:(NSString *)reason;

@end

NS_ASSUME_NONNULL_END
