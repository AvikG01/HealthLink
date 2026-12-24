import Doctor from "../models/doctor.models.js";
import SlotRequest from "../models/slotRequest.model.js";
import Schedule from "../models/schedule.model.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import jwt from "jsonwebtoken";
import nodemailer from "nodemailer";
import { uploadToCloud } from "../utils/cloudinary.js";
import { sendOtp } from "../utils/sendotp.js";
import { REFRESH_TOKEN_SECRET } from "../config/auth.js";
const generateOTP = () => Math.floor(100000 + Math.random() * 900000).toString();

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

const cookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax'
};

const generateAccessRefreshTokens = async (doctorId) => {
  try {
    const doctor = await Doctor.findById(doctorId);
    const accessToken = doctor.generateAccessToken();
    const refreshToken = doctor.generateRefreshToken();
    doctor.refreshToken = refreshToken;
    await doctor.save({ validateBeforeSave: false });
    return { accessToken, refreshToken };
  } catch (err) {
    throw new ApiError(
      500,
      "Something went wrong while generating refresh and access token"
    );
  }
};

const registerDoctor = asyncHandler(async (req, res) => {
  try {
    const { name, email, phone, password, specialization, experience, degree, age, gender } = req.body;

    if ([name, email, phone, password, specialization, experience, degree, age, gender].some((field) => !field?.toString().trim())) {
      throw new ApiError(400, "All fields are required");
    }

    const existingDoctor = await Doctor.findOne({ $or: [{ email }, { phone }] });
    if (existingDoctor) throw new ApiError(400, "Email or phone number already exists");

    if (!req.file) {
      throw new ApiError(400, "Avatar file is required");
    }

    const avatar = await uploadToCloud(req.file.path);
    if (!avatar) throw new ApiError(500, "Avatar upload failed");

    const otp = generateOTP();
    const otpExpires = new Date(Date.now() + 5 * 60 * 1000);

    // Send Email OTP (non-blocking — don't crash registration if email fails)
    transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: email,
      subject: "Your OTP for HealthLink Verification",
      html: `<p>Your OTP is: <strong>${otp}</strong></p><p>This OTP is valid for 5 minutes.</p>`,
    }).catch((err) => {
      console.warn("⚠️ Email OTP failed (non-fatal):", err.message);
    });

    const doctor = await Doctor.create({
      name,
      email,
      phone,
      password,
      specialization,
      experience,
      degree,
      age,
      gender,
      avatar: avatar.url,
      verified: false,
      otp,
      otpExpires,
    });

    const userFromDB = await Doctor.findById(doctor._id).select("-password -refreshToken");

    return res.status(201).json(new ApiResponse(200, userFromDB, "Doctor Registered Successfully! Please verify your email."));
  } catch (error) {
    // You can log here if needed
    return res.status(error.statusCode || 500).json({ message: error.message });
  }
});

const verifyEmail = asyncHandler(async (req, res) => {
  const { email, otp } = req.body;
  if (!email || !otp) throw new ApiError(400, "Email and OTP are required");

  const doctor = await Doctor.findOne({ email });
  if (!doctor) throw new ApiError(400, "Doctor not found");

  if (doctor.otp !== otp || doctor.otpExpires < new Date()) {
    throw new ApiError(400, "Invalid or expired OTP");
  }

  doctor.verified = true;
  doctor.otp = undefined;
  doctor.otpExpires = undefined;
  await doctor.save();

  const { accessToken, refreshToken } = await generateAccessRefreshTokens(doctor._id);

  res
    .status(200)
    .cookie("accessToken", accessToken, cookieOptions)
    .cookie("refreshToken", refreshToken, cookieOptions)
    .json(new ApiResponse(200, { doctorId: doctor._id, accessToken, refreshToken, message: "Email verified successfully" }));
});

const loginDoctor = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const doctor = await Doctor.findOne({ email });
  if (!doctor) {
    throw new ApiError(404, "requested User doesn't even exist");
  }

  // Check if password is correct
  const valid = await doctor.isPasswordCorrect(password);
  if (!valid) {
    throw new ApiError(401, "Invalid user credentials");
  }
  if (!doctor.verified) throw new ApiError(401, "Please verify your email first");

  // Generate Access and Refresh Tokens
  const { accessToken, refreshToken } = await generateAccessRefreshTokens(
    doctor._id
  );

  // Send Access and Refresh Tokens as Cookies
  const loggedUserFromDB = await Doctor.findById(doctor._id).select(
    "-password -refreshToken"
  );

  // Return Logged In User and Tokens
  return res
    .status(200)
    .cookie("accessToken", accessToken, cookieOptions)
    .cookie("refreshToken", refreshToken, cookieOptions)
    .json(
      new ApiResponse(
        200,
        {
          doctor: loggedUserFromDB,
          accessToken,
          refreshToken,
        },
        "Doctor logged In Successfully"
      )
    );
});

const logoutDoctor = asyncHandler(async (req, res) => {
  if (!req.doctor?._id) {
    throw new ApiError(401, "Unauthorized: Doctor session required");
  }

  await Doctor.findByIdAndUpdate(req.doctor._id, { $unset: { refreshToken: 1 } }, { new: true });

  return res
    .status(200)
    .clearCookie("accessToken", cookieOptions)
    .clearCookie("refreshToken", cookieOptions)
    .json(new ApiResponse(200, {}, "Doctor logged Out successfuly"));
});

const refreshAccessToken = asyncHandler(async (req, res) => {
  const incomingToken = req.cookies.refreshToken || req.body.refreshToken;


  if (!incomingToken)
    throw new ApiError(401, "Unauthorized Request");

  const decodedToken = jwt.verify(
    incomingToken,
    REFRESH_TOKEN_SECRET
  );


  const doctor = await Doctor.findById(decodedToken._id);
  if (!doctor || incomingToken !== doctor.refreshToken)
    throw new ApiError(401, "Invalid or expired refresh token");

  const { accessToken, refreshToken } = await generateAccessRefreshTokens(
    doctor._id
  );

  return res
    .status(200)
    .cookie("accessToken", accessToken, cookieOptions)
    .cookie("refreshToken", refreshToken, cookieOptions)
    .json(
      new ApiResponse(
        200,
        { accessToken, refreshToken },
        "Token Refreshed"
      )
    );
});

// Get Current user data lol
const getCurrentDoctor = asyncHandler(async (req, res) => {
  if (!req.doctor?._id) {
    throw new ApiError(401, "Unauthorized: Doctor session required");
  }

  return res
    .status(200)
    .json(new ApiResponse(200, req.doctor, "Current User Data"));
});


const updateDoctor = asyncHandler(async (req, res) => {
  const { name, email, phone, password, specialization, experience, degree, age, gender } = req.body;

  const doctor = await Doctor.findById(req.doctor._id);
  if (!doctor) throw new ApiError(404, "Doctor not found");

  // Check for existing email or phone if updated
  if ((email && email !== doctor.email) || (phone && phone !== doctor.phone)) {
    const existingDoctor = await Doctor.findOne({
      $or: [{ email }, { phone }],
      _id: { $ne: doctor._id },
    });

    if (existingDoctor) throw new ApiError(400, "Email or phone already in use");
  }

  if (name) doctor.name = name;
  if (email) doctor.email = email;
  if (phone) doctor.phone = phone;
  if (specialization) doctor.specialization = specialization;
  if (experience) doctor.experience = experience;
  if (degree) doctor.degree = degree;
  if (age) doctor.age = age;
  if (gender) doctor.gender = gender;

  if (password) {
    doctor.password = password;
  }

  if (req.file?.path) {
    const avatar = await uploadToCloud(req.file.path);
    if (!avatar) throw new ApiError(500, "Avatar upload failed");
    doctor.avatar = avatar.url;
  }

  await doctor.save();
  const updatedDoctor = await Doctor.findById(doctor._id).select("-password -refreshToken");

  return res.status(200).json(new ApiResponse(200, updatedDoctor, "Doctor updated successfully"));
});

const verifyOtp = asyncHandler(async (req, res) => {
  const { doctorId, otp } = req.body;

  if (!doctorId || !otp) throw new ApiError(400, "Doctor ID and OTP are required");

  const doctor = await Doctor.findById(doctorId);
  if (!doctor) throw new ApiError(404, "Doctor not found");

  if (doctor.otp !== otp || doctor.otpExpires < Date.now()) {
    throw new ApiError(400, "Invalid or expired OTP");
  }

  // OTP verified, mark doctor as verified
  doctor.verified = true;
  doctor.otp = null;
  doctor.otpExpires = null;
  await doctor.save();

  // Generate authentication tokens
  const { accessToken, refreshToken } = await generateAccessRefreshTokens(doctor._id);

  // Set secure cookies
  return res
    .status(200)
    .cookie("accessToken", accessToken, cookieOptions)
    .cookie("refreshToken", refreshToken, cookieOptions)
    .json(new ApiResponse(200, { doctorId: doctor._id, accessToken, refreshToken, message: "OTP verified successfully!" }));
});


const getAllDoctors = asyncHandler(async (req, res) => {
  try {
    const {
      page = 1,
      limit = 10,
      specialization,
      experience,
      gender,
      verified,
      search
    } = req.query;

    // Build filter object
    const filter = {};

    if (specialization) {
      filter.specialization = { $regex: specialization, $options: 'i' };
    }

    if (experience) {
      filter.experience = { $gte: parseInt(experience) };
    }

    if (gender) {
      filter.gender = gender;
    }

    if (verified !== undefined) {
      filter.verified = verified === 'true';
    }

    // Search functionality (name, email, specialization)
    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
        { specialization: { $regex: search, $options: 'i' } }
      ];
    }

    // Calculate pagination
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Get total count for pagination info
    const totalDoctors = await Doctor.countDocuments(filter);

    // Fetch doctors with pagination and exclude sensitive fields
    const doctors = await Doctor.find(filter)
      .select('-password -refreshToken -otp -otpExpires')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    // Pagination metadata
    const totalPages = Math.ceil(totalDoctors / parseInt(limit));
    const hasNextPage = parseInt(page) < totalPages;
    const hasPrevPage = parseInt(page) > 1;

    const paginationInfo = {
      currentPage: parseInt(page),
      totalPages,
      totalDoctors,
      limit: parseInt(limit),
      hasNextPage,
      hasPrevPage
    };

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          doctors,
          pagination: paginationInfo
        },
        `Found ${doctors.length} doctors`
      )
    );
  } catch (error) {
    throw new ApiError(500, "Error fetching doctors: " + error.message);
  }
});

const getDoctorById = asyncHandler(async (req, res) => {
  try {
    const { id } = req.params;

    // Validate ObjectId format
    if (!id.match(/^[0-9a-fA-F]{24}$/)) {
      throw new ApiError(400, "Invalid doctor ID format");
    }

    // Find doctor by ID and exclude sensitive fields
    const doctor = await Doctor.findById(id).select(
      '-password -refreshToken -otp -otpExpires'
    );

    if (!doctor) {
      throw new ApiError(404, "Doctor not found");
    }

    // Only return verified doctors for public access
    // If you want to allow access to unverified doctors for admin, add auth middleware
    if (!doctor.verified) {
      throw new ApiError(404, "Doctor profile not available");
    }

    return res.status(200).json(
      new ApiResponse(200, doctor, "Doctor details fetched successfully")
    );
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    throw new ApiError(500, "Error fetching doctor details: " + error.message);
  }
});

const getDoctorAppointments = asyncHandler(async (req, res) => {
  const doctorId = req.doctor?._id;
  if (!doctorId) {
    throw new ApiError(401, "Doctor authentication required");
  }

  const { status } = req.query;

  const filter = { doctorId };
  if (status && status !== 'all') {
    if (status === 'confirmed') {
      filter.status = 'accepted';
    } else if (status === 'cancelled') {
      filter.status = 'rejected';
    } else {
      filter.status = status;
    }
  }

  const slotRequests = await SlotRequest.find(filter)
    .populate({
      path: 'patientId',
      model: 'Client',
      select: 'name email phone avatar age gender'
    })
    .sort({ createdAt: -1 });

  const appointments = slotRequests.map(reqObj => {
    let startTime;
    try {
      const parsedDate = new Date(`${reqObj.date} ${reqObj.time}`);
      if (isNaN(parsedDate.getTime())) {
        startTime = new Date(reqObj.date).toISOString();
      } else {
        startTime = parsedDate.toISOString();
      }
    } catch (err) {
      startTime = new Date(reqObj.date || Date.now()).toISOString();
    }

    return {
      _id: reqObj._id,
      clientId: {
        _id: reqObj.patientId?._id || null,
        name: reqObj.patientId?.name || "Unknown Patient",
        email: reqObj.patientId?.email || "N/A",
        phone: reqObj.patientId?.phone || "N/A",
        avatar: reqObj.patientId?.avatar || "",
        age: reqObj.patientId?.age || null,
        gender: reqObj.patientId?.gender || "Other"
      },
      slotId: {
        startTime: startTime
      },
      status: reqObj.status === 'accepted' ? 'confirmed' : (reqObj.status === 'rejected' ? 'cancelled' : reqObj.status),
      notes: "Slot Request Fee: INR " + reqObj.fee
    };
  });

  return res.status(200).json(
    new ApiResponse(
      200,
      { appointments },
      "Doctor appointments retrieved successfully"
    )
  );
});

const updateDoctorAppointmentStatus = asyncHandler(async (req, res) => {
  const { appointmentId } = req.params;
  const { status } = req.body; // 'confirmed', 'completed', or 'cancelled'
  
  const doctorId = req.doctor?._id;
  if (!doctorId) {
    throw new ApiError(401, "Doctor authentication required");
  }

  const validStatuses = ['confirmed', 'completed', 'cancelled'];
  if (!validStatuses.includes(status)) {
    throw new ApiError(400, "Invalid status updated");
  }

  const slotRequest = await SlotRequest.findById(appointmentId);
  if (!slotRequest) {
    throw new ApiError(404, "Appointment slot request not found");
  }

  if (slotRequest.doctorId.toString() !== doctorId.toString()) {
    throw new ApiError(403, "You do not have permission to update this appointment");
  }

  const schedule = await Schedule.findById(slotRequest.scheduleId);
  if (!schedule) {
    throw new ApiError(404, "Associated schedule not found");
  }

  const slot = schedule.slots[slotRequest.slotIndex];
  if (!slot) {
    throw new ApiError(400, "Invalid slot index associated");
  }

  if (status === 'confirmed') {
    slotRequest.status = 'accepted';
    slotRequest.paymentStatus = 'unpaid';
    slot.isBooked = true;
    slot.bookedBy = slotRequest.patientId;
  } else if (status === 'cancelled') {
    slotRequest.status = 'rejected';
    slot.isBooked = false;
    slot.bookedBy = null;
    slot.requestId = null;
  } else if (status === 'completed') {
    slotRequest.status = 'completed';
    slot.isBooked = true;
    slot.bookedBy = slotRequest.patientId;
  }

  await slotRequest.save();
  await schedule.save();

  return res.status(200).json(
    new ApiResponse(
      200,
      { slotRequest },
      `Appointment status updated to ${status} successfully`
    )
  );
});

// Export the new functions along with existing ones
export {
  registerDoctor,
  loginDoctor,
  verifyOtp,
  verifyEmail,
  logoutDoctor,
  refreshAccessToken,
  getCurrentDoctor,
  updateDoctor,
  getAllDoctors,
  getDoctorById,
  getDoctorAppointments,
  updateDoctorAppointmentStatus,
};