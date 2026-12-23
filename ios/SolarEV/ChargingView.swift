import SwiftUI

/// One car's charging: now, this session, and the last 7 days, with where the power came from.
/// Opened by tapping a notification or a car card. Refreshes every 5 s while open.
struct ChargingView: View {
    let store: Store
    let route: ChargingRoute

    @State private var data: ChargingData?
    @State private var failed = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let data, let car = data.car {
                    NowCard(car: car, toLimitMin: data.toLimitMin, at: data.at)
                    if let session = data.session {
                        SessionCard(session: session, at: data.at)
                    } else {
                        Card { Text("No charging seen in the last 7 days.").foregroundStyle(.secondary) }
                    }
                    if let days = data.days, !days.isEmpty {
                        DaysCard(days: days)
                    }
                    Text("Energy counts only the time the bridge had a Bluetooth link to the car. Power comes from solar first, then the house battery, then the grid.")
                        .font(.footnote).foregroundStyle(.secondary)
                } else if failed {
                    BadgeView(badge: Badge(tone: .bad, text: "Can't reach home right now"))
                } else {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
        .refreshable { await load() }
        .navigationTitle(data?.car?.name ?? "Charging")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    private func load() async {
        if let fresh = await store.loadCharging(car: route.car) {
            data = fresh
            failed = false
        } else if data == nil {
            failed = true
        }
    }
}

private struct Card<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) { content }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 16))
    }
}

private enum Energy {
    static func kWh(_ v: Double) -> String { String(format: "%.1f kWh", v) }

    static func duration(minutes: Double) -> String {
        let m = Int(minutes.rounded())
        return m < 60 ? "\(m) min" : "\(m / 60) h \(m % 60) min"
    }

    /// Solar is the goal (blue, ✓). The house battery is in between (yellow, ≈). The grid is left neutral on
    /// purpose: the night top-off uses it on the cheap rate by design, so it isn't "bad".
    enum Source: CaseIterable {
        case solar, battery, grid

        var label: String {
            switch self {
            case .solar: "Solar"
            case .battery: "House battery"
            case .grid: "Grid"
            }
        }

        var tone: Badge.Tone {
            switch self {
            case .solar: .good
            case .battery: .middle
            case .grid: .neutral
            }
        }

        func color(_ palette: Palette) -> Color {
            switch self {
            case .solar: palette.good
            case .battery: palette.middle
            case .grid: Color.primary.opacity(0.35)
            }
        }
    }
}

private struct NowCard: View {
    let car: ChargingData.Car
    let toLimitMin: Double?
    let at: Double

    var body: some View {
        Card {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(car.soc.map { "\(Format.whole($0))%" } ?? "–")
                    .font(.system(size: 44, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(car.link == "linked" ? .primary : .secondary)
                if let limit = car.limit {
                    Text("limit \(Format.whole(limit))%").font(.subheadline).foregroundStyle(.secondary)
                }
            }
            HStack(spacing: 6) {
                if car.charging == true { Image(systemName: "bolt.fill").accessibilityHidden(true) }
                Text(status).font(.subheadline.weight(car.charging == true ? .semibold : .regular))
            }
            if car.charging == true, let toLimitMin, let limit = car.limit {
                Text("About \(Energy.duration(minutes: toLimitMin)) to \(Format.whole(limit))% at this rate")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if car.link != "linked" {
                let note = car.socTs.map { "Last real reading \(Format.when($0, serverNow: at)), \(Format.ago(at - $0))" } ?? "No real reading yet"
                BadgeView(badge: Badge(tone: .middle, text: "No Bluetooth link now. \(note)"))
            }
        }
    }

    private var status: String {
        guard car.link == "linked" else { return "Charging state unknown" }
        if car.charging == true {
            var parts = ["Charging"]
            if let amps = car.amps { parts.append("\(Format.whole(amps)) A") }
            if let w = car.powerW, w > 0 { parts.append(Format.kW(w)) }
            return parts.joined(separator: " · ")
        }
        if car.plugged == true { return car.chargeState == "Complete" ? "Plugged in, at its limit" : "Plugged in, not charging" }
        return "Not plugged in"
    }
}

private struct SessionCard: View {
    let session: ChargingData.Session
    let at: Double

    var body: some View {
        Card {
            Text(session.active ? "This session" : "Last session").font(.headline)
            Text(timeLine).font(.subheadline)
            if let a = session.startSoc, let b = session.endSoc {
                Text("\(Format.whole(a))% → \(Format.whole(b))%").font(.subheadline)
            }
            if let added = session.addedKwh {
                Text("Added \(Energy.kWh(added)) (the car's count)").font(.subheadline)
            }
            SourceBreakdown(solar: session.solarKwh, battery: session.batteryKwh, grid: session.gridKwh)
        }
    }

    private var timeLine: String {
        let start = Format.when(session.start, serverNow: at)
        let length = Energy.duration(minutes: session.minutes)
        return session.active ? "Since \(start), \(length) so far" : "\(start), \(length)"
    }
}

/// A stacked bar plus a labelled line per source, so the split never depends on colour alone.
private struct SourceBreakdown: View {
    let solar: Double
    let battery: Double
    let grid: Double
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let palette = Palette(scheme: scheme)
        let total = solar + battery + grid
        VStack(alignment: .leading, spacing: 6) {
            StackedBar(parts: [(solar, Energy.Source.solar), (battery, .battery), (grid, .grid)], palette: palette)
            ForEach(Energy.Source.allCases, id: \.self) { source in
                let v = value(source)
                HStack(spacing: 6) {
                    Text(Badge(tone: source.tone, text: "").symbol).fontWeight(.bold)
                        .foregroundStyle(palette.foreground(source.tone))
                        .accessibilityHidden(true)
                    Text(source.label)
                    Spacer()
                    Text(total > 0 ? "\(Energy.kWh(v)) · \(Format.whole(v / total * 100))%" : Energy.kWh(v))
                        .monospacedDigit().foregroundStyle(.secondary)
                }
                .font(.subheadline)
            }
        }
    }

    private func value(_ s: Energy.Source) -> Double {
        switch s {
        case .solar: solar
        case .battery: battery
        case .grid: grid
        }
    }
}

private struct StackedBar: View {
    let parts: [(Double, Energy.Source)]
    let palette: Palette

    var body: some View {
        let total = parts.reduce(0) { $0 + $1.0 }
        GeometryReader { geo in
            HStack(spacing: 1) {
                if total > 0 {
                    ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                        if part.0 > 0 {
                            Rectangle().fill(part.1.color(palette))
                                .frame(width: max(2, (geo.size.width - 2) * part.0 / total))
                        }
                    }
                } else {
                    Rectangle().fill(Color.primary.opacity(0.1))
                }
            }
            .clipShape(Capsule())
        }
        .frame(height: 10)
        .accessibilityHidden(true)
    }
}

private struct DaysCard: View {
    let days: [ChargingData.Day]
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let palette = Palette(scheme: scheme)
        let most = max(days.map(\.kwh).max() ?? 0, 1)
        let total = days.reduce(0) { $0 + $1.kwh }
        let solar = days.reduce(0) { $0 + $1.solarKwh }
        Card {
            Text("Last 7 days").font(.headline)
            Text(total > 0 ? "\(Energy.kWh(total)), \(Format.whole(solar / total * 100))% from solar" : "No charging seen")
                .font(.subheadline)
            ForEach(days.reversed()) { d in
                HStack(spacing: 8) {
                    Text(label(d.day)).font(.footnote).frame(width: 58, alignment: .leading)
                    GeometryReader { geo in
                        StackedBar(parts: [(d.solarKwh, .solar), (d.batteryKwh, .battery), (d.gridKwh, .grid)], palette: palette)
                            .frame(width: d.kwh > 0 ? max(6, geo.size.width * d.kwh / most) : 0)
                    }
                    .frame(height: 10)
                    Text(d.kwh > 0 ? Energy.kWh(d.kwh) : "–").font(.footnote).monospacedDigit()
                        .frame(width: 64, alignment: .trailing).foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(label(d.day)): \(Energy.kWh(d.kwh)), \(Energy.kWh(d.solarKwh)) from solar")
            }
        }
    }

    private func label(_ day: String) -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        guard let date = f.date(from: day) else { return day }
        if Calendar.current.isDateInToday(date) { return "Today" }
        return date.formatted(.dateTime.weekday(.abbreviated).day())
    }
}
