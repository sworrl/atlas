package sgp4

// geomath additions to the vendored go-satellite (BSD-2-Clause, see LICENSE):
// an error-returning constructor and propagation by minutes since epoch.

import "fmt"

// New parses and initialises a TLE without ever terminating the process.
func New(line1, line2 string, g Gravity) (sat Satellite, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("sgp4: bad TLE: %v", r)
		}
	}()
	if len(line1) < 69 || len(line2) < 69 {
		return sat, fmt.Errorf("sgp4: TLE lines must be 69 characters")
	}
	sat = TLEToSat(line1, line2, g)
	if sat.Error != 0 {
		return sat, fmt.Errorf("sgp4: init error %d", sat.Error)
	}
	return sat, nil
}

// EpochJD is the element set epoch as a Julian date (UTC).
func (s *Satellite) EpochJD() float64 { return s.jdsatepoch }

// PropagateMinutes returns TEME position (km) and velocity (km/s) at
// tsince minutes from epoch, with the SGP4 error code (0 = ok).
func PropagateMinutes(sat Satellite, tsince float64) (pos, vel Vector3, code int64) {
	pos, vel = sgp4(&sat, tsince)
	return pos, vel, sat.Error
}
