import Foundation
import Observation

/// GET /api/mobile/charging?car=Car 1 (src/mobileCharging.js on the server): one car's charging, opened by a
/// notification tap or a car card. Energy counts only time the bridge had a real Bluetooth link to the car.
struct ChargingData: Codable, Equatable, Sendable {
    struct Session: Codable, Equatable, Sendable {
        var start: Double
        var end: Double
        var active: Bool
        var minutes: Double
        var startSoc: Double?
        var endSoc: Double?
        var addedKwh: Double? // the car's own count for this session
        var kwh: Double // what the bridge saw, split below
        var solarKwh: Double
        var batteryKwh: Double
        var gridKwh: Double
    }

    struct Day: Codable, Equatable, Sendable, Identifiable {
        var day: String // YYYY-MM-DD, local to the server
        var kwh: Double
        var solarKwh: Double
        var batteryKwh: Double
        var gridKwh: Double

        var id: String { day }
    }

    /// The car as /api/mobile describes it, plus its usable pack size.
    struct Car: Codable, Equatable, Sendable {
        var key: String
        var name: String
        var link: String?
        var soc: Double?
        var socTs: Double?
        var limit: Double?
        var charging: Bool?
        var chargeState: String?
        var plugged: Bool?
        var powerW: Double?
        var amps: Double?
        var lastLinkTs: Double?
        var kwh: Double?
    }

    var at: Double
    var car: Car?
    var session: Session?
    var toLimitMin: Double?
    var days: [Day]?
}

/// Which car's charging screen to open. Pushed onto the main screen's navigation stack.
struct ChargingRoute: Hashable, Sendable {
    var car: String? // nil = the car the bridge is on
}

/// A notification tap, handed from the app delegate to the main screen. Survives a cold launch: the screen
/// picks it up when it appears.
@MainActor
@Observable
final class NotificationRoute {
    static let shared = NotificationRoute()
    var pending: ChargingRoute?
}
